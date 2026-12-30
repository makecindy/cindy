import answerPicture from '../../../src/renderer/assets/cindy-share-character.jpg';
import answerVideo from '../../../src/renderer/assets/wallpapers/cindy-window.mp4?url';
import answerAudio from '../../../native/agent-island/sounds/startup-chime.mp3?url';
import { makerChatStore } from '../../../src/renderer/lib/makerChatStore';
import { useEffect, useRef, useState } from 'react';
import { botGroupSidebarSessionId, hydrateGroupThreadTabState } from '../../../src/renderer/features/bots/botGroupSidebarSession';
import { GroupThreadTabBody } from '../../../src/renderer/features/right-sidebar/plugins/group-thread/GroupThreadTabBody';
import { Link, Route, Routes, useNavigate, useSearchParams } from 'react-router-dom';
import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { AppFrame, ctx, forbid, mountPage, subscription } from '../../ui-page/harness';
import type { BotGroupSummary } from '../../../src/shared/botGroupChat';
import { BotGroupSidebarRow } from '../../../src/renderer/features/bots/BotGroupSidebarRow';
import { BotGroupChatView } from '../../../src/renderer/features/bots/BotGroupChatView';
import { BotGroupComposer } from '../../../src/renderer/features/bots/BotGroupComposer';
import { BotGroupSettingsDrawer } from '../../../src/renderer/features/bots/BotGroupSettingsDrawer';
import { BOT_GROUP_SETTINGS_PARAM } from '../../../src/renderer/features/bots/botGroupPresentation';
import { refreshBotGroups } from '../../../src/renderer/features/bots/botGroupStore';
import { ContentHeaderSlot } from '../../../src/renderer/components/layout/ContentHeader';
import { DeviceConnectionIndicator } from '../../../src/renderer/features/remote-device/DeviceConnectionIndicator';
import { acknowledgeNewDevices } from '../../../src/renderer/features/remote-device/deviceSeenRegistry';
import { closeDeviceStatusModal, useDeviceStatusModalState } from '../../../src/renderer/features/remote-device/deviceStatusModalStore';
import { getDefaultVoiceInputSettings } from '../../../src/shared/voiceInputData';
import { applyRemoteSessionActivity } from '../../../src/renderer/features/device-link/remoteSessionActivityStore';

if (!crypto.randomUUID) {
  let sequence = 0;
  crypto.randomUUID = () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`;
}

interface GroupData {
  topicPreview?: boolean;
  noAssistantComputers?: boolean;
  planRead?: 'talk' | 'work' | 'missing';
  processRecord?: boolean;
  processVariant?: 'empty' | 'late';
  processEmpty?: boolean;
  processUnavailable?: boolean;
  processOtherOwner?: boolean;
  sendStatus?: boolean;
  sharePending?: boolean;
  workState?: 'thinking' | 'reading-file' | 'testing' | 'waiting' | 'stopping' | 'unknown' | 'queued';
  workRemote?: boolean;
  canStop?: boolean;
  workParallel?: boolean;
  workRequesterNames?: string[];
  workReadonly?: boolean;
  planningForeign?: boolean;
  workQueuedStep?: boolean;
  workLastStopping?: boolean;
  workNoStart?: boolean;
  bodyAnswer?: boolean;
  remoteLimits?: boolean;
  modelFailures?: boolean;
  effortFailure?: boolean;
  name: string;
  members: Array<{ botId: string; name: string }>;
  messages: number;
  entryReadSequence?: string;
  unreadBacklog?: boolean;
  sidebar: boolean;
  controlled?: boolean;
  bubbles?: boolean;
  narrowBubbles?: boolean;
  paneWidth?: number;
  wrappedReactions?: boolean;
  reactionMotion?: boolean;
  reactionHover?: boolean;
  reactionRecents?: boolean;
  replyComposer?: boolean;
  arrangement?: Queue;
  workMentioned?: boolean;
  division?: Division;
  settings?: boolean;
  threadUnread?: boolean;
  threadPanel?: boolean;
  threadFocusReturn?: boolean;
  threadRowHit?: boolean;
  threadWork?: boolean;
  threadWorkTall?: boolean;
  readReceipts?: boolean;
  readReceiptsFill?: boolean;
  readReceiptsMask?: boolean;
  readReceiptsTeammates?: boolean;
  readReceiptsLargeGroup?: boolean;
  readReceiptsAttachments?: boolean | 'files' | 'images';
  topicMode?: 'open' | 'managers-only' | 'v2-manager' | 'v2-slowmode';
}

const T0 = 1700000000000;
const MINUTE = 60_000;
const message = (fields: Record<string, unknown>) => ({
  kind: 'message',
  authorKind: 'user',
  authorBotId: null,
  authorName: '',
  mentions: { all: false, botIds: [] },
  noticeCode: null,
  planId: null,
  files: [],
  attachments: [],
  ...fields,
});

function bodyMessages() {
  const component = '```cindy-ui\n' + [
    { seq: 1, version: 1, op: 'create', id: 'title', kind: 'heading', props: { text: '发布前检查' } },
    { seq: 2, op: 'create', id: 'literal', kind: 'text', props: { text: '保留 <name>、*literal* 和 & 符号' } },
    { seq: 3, op: 'create', id: 'list', kind: 'markdown', props: { text: '- 正文可以阅读\n- **重点**保持格式' } },
    { seq: 4, op: 'create', id: 'image', kind: 'image', props: { src: 'cindy-media://blobs/fixture-image.png', alt: '图片说明保留', caption: '图片标题保留' } },
    { seq: 5, op: 'create', id: 'unnamed-image', kind: 'image', props: { src: '/private/tmp/fixture-image.png' } },
    ...Object.entries({ image: answerPicture, video: answerVideo, audio: answerAudio }).map(([kind, asset], index) => ({ seq: index + 6, op: 'create', id: `public-${kind}`, kind, props: { src: new URL(asset, location.href).href, alt: `public-${kind}`, style: { maxHeight: 120 } } })),
  ].map(item => JSON.stringify(item)).join('\n') + '\n```';
  return [
    message({ id: 'body-user', sequence: 1, content: '请整理发布前检查', createdAt: T0 }),
    message({ id: 'body-bot', sequence: 2, authorKind: 'bot', authorBotId: 'a', authorName: 'Aster',
      content: '这是检查结果。\n\n' + component + '\n\n以上是本轮结论。', createdAt: T0 + MINUTE }),
    message({ id: 'body-plain', sequence: 3, authorKind: 'bot', authorBotId: 'b', authorName: 'Nova',
      content: '普通回复的 **加粗** 和段落保持原样。', createdAt: T0 + 2 * MINUTE }),
  ];
}

const READ_RECEIPT_PREVIEW_IMAGE = 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="280" height="140"><rect width="280" height="140" rx="12" fill="#f7f7f5"/><rect x="16" y="16" width="120" height="14" rx="4" fill="#d4d4d0"/><rect x="16" y="42" width="248" height="12" rx="4" fill="#e5e5e0"/><rect x="16" y="64" width="216" height="12" rx="4" fill="#e5e5e0"/><rect x="16" y="102" width="96" height="10" rx="4" fill="#d4d4d0"/></svg>',
);
const READ_RECEIPT_PORTRAIT_IMAGE = 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="140" height="180"><rect width="140" height="180" rx="12" fill="#dce7f2"/><rect x="16" y="20" width="84" height="14" rx="4" fill="#9fb8d1"/><rect x="16" y="48" width="108" height="10" rx="4" fill="#b8cbe0"/><rect x="16" y="70" width="92" height="10" rx="4" fill="#b8cbe0"/><circle cx="70" cy="132" r="24" fill="#89a8c9"/></svg>',
);
const READ_RECEIPT_LONG_IMAGE = 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="480"><rect width="120" height="480" fill="#eef2e6"/><rect x="14" y="20" width="92" height="16" rx="4" fill="#b4c49b"/><rect x="14" y="54" width="84" height="12" rx="4" fill="#cbd6b8"/><rect x="14" y="84" width="92" height="12" rx="4" fill="#cbd6b8"/><rect x="14" y="120" width="92" height="110" rx="8" fill="#d9e2c9"/></svg>',
);
const READ_RECEIPT_COMPACT_IMAGE = 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="96"><rect width="200" height="96" rx="12" fill="#efe6dc"/><rect x="14" y="16" width="96" height="12" rx="4" fill="#cab8a3"/><rect x="14" y="40" width="172" height="10" rx="4" fill="#dccfc0"/><rect x="14" y="60" width="140" height="10" rx="4" fill="#dccfc0"/></svg>',
);

function readReceiptMessages(fill = false) {
  const mine = (id: string, sequence: number, content: string, readByOthers: boolean, extra: Record<string, unknown> = {}) =>
    message({ id, sequence, isSelf: true, content, readByOthers, serverSequence: String(sequence), createdAt: T0 + sequence * MINUTE, ...extra });
  if (fill) return Array.from({ length: 30 }, (_, index) => mine(`rr-fill-${index}`, index + 1, '一二三四五六七八九十'.repeat(9).slice(0, 50 + index * 2) + '。', index % 2 === 0));
  return [
    message({ id: 'rr-peer', sequence: 1, authorKind: 'user', isSelf: false, authorBotId: 'g', authorName: 'Ada', content: '周四的发版说明谁来写？', serverSequence: '1', createdAt: T0 }),
    mine('rr-short-read', 2, '好的', true),
    mine('rr-short-sent', 3, '收到', false),
    mine('rr-many', 4, '初稿已经放进共享文档了，大家有空都看看。', true),
    mine('rr-multi', 5, '周五评审的安排：\n1. 上午十点过需求\n2. 下午两点看设计稿，有问题当场提\n3. 五点前把结论写进文档', true),
    mine('rr-quote', 6, '我来写，今天下班前给大家看。', false, {
      quote: { messageId: 'rr-peer', authorName: 'Ada', authorKind: 'user', excerpt: '周四的发版说明谁来写？', attachmentCount: 0, attachmentName: null, sequence: 1 } }),
    mine('rr-file', 7, '', true, { attachments: [
      { id: 'rr-file-1', name: '发版说明-草稿.pdf', category: 'pdf', mimeType: 'application/pdf', size: 20480, url: null, path: null }] }),
    mine('rr-reaction', 8, '另外周五的评审我可能会晚到十分钟。', true, { reactions: [{ emoji: '👍', count: 2, me: false }] }),
    mine('rr-fill', 9, '周五的评审改到了下午三点半在四楼会议室，请各位提前十分钟到场。', false),
    mine('rr-list', 10, '评审前请确认：\n- 需求文档已更新\n- 设计稿已上传到共享目录\n- 测试用例已经评审过', true),
    mine('rr-code', 11, '构建命令如下：\n```sh\npnpm install && pnpm build\n```', false),
    mine('rr-thread', 12, '大家看看这个话题里的几条回复。', true, { replyCount: 3, threadPreview: { replies: [
      { id: 'rt-1', authorKind: 'user', authorBotId: null, authorName: 'Me', isSelf: true, text: '这条已读', attachments: [], createdAt: T0 + 10 * MINUTE },
      { id: 'rt-2', authorKind: 'user', authorBotId: null, authorName: 'Me', isSelf: true, text: '这条还没人读到', attachments: [], createdAt: T0 + 11 * MINUTE },
    ], responders: [{ id: 'rt-1', authorKind: 'user', authorBotId: null, authorName: 'Me' }] } }),
  ];
}

function attachmentReadReceiptMessages(kind: boolean | 'files' | 'images' = true) {
  const mine = (id: string, sequence: number, content: string, readByOthers: boolean, extra: Record<string, unknown> = {}) =>
    message({ id, sequence, isSelf: true, content, readByOthers, serverSequence: String(sequence), createdAt: T0 + sequence * MINUTE, ...extra });
  if (kind === 'files') {
    return [
      mine('rra-file-only', 1, '', true, { attachments: [
        { id: 'rra-file-1', name: '发版说明-草稿.pdf', category: 'pdf', mimeType: 'application/pdf', size: 20480, url: null, path: '/tmp/release-notes.pdf' }] }),
      mine('rra-files-multi', 2, '', true, { attachments: [
        { id: 'rra-file-2a', name: '设计规范.pdf', category: 'pdf', mimeType: 'application/pdf', size: 10240, url: null, path: '/tmp/design.pdf' },
        { id: 'rra-file-2b', name: '接口文档.md', category: 'text', mimeType: 'text/markdown', size: 4096, url: null, path: '/tmp/api.md' },
        { id: 'rra-file-2c', name: 'release-v2.json', category: 'code', mimeType: 'application/json', size: 2048, url: null, path: '/tmp/release-v2.json' },
        { id: 'rra-file-2d', name: 'Q4-产品发布汇总报告-最终版.xlsx', category: 'file', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', size: 40960, url: null, path: '/tmp/q4-summary.xlsx' }] }),
      mine('rra-file-text', 3, '这是最新的变更清单，大家帮看下。', false, { attachments: [
        { id: 'rra-file-3', name: 'changelog.md', category: 'text', mimeType: 'text/markdown', size: 4096, url: null, path: '/tmp/changelog.md' }] }),
      mine('rra-file-pending', 4, '', true, { attachments: [
        { id: 'rra-file-4a', name: '录音纪要.m4a', category: 'file', mimeType: 'audio/mp4', size: 81920, url: null, path: null, state: 'loading' },
        { id: 'rra-file-4b', name: '故障日志.log', category: 'file', mimeType: 'text/plain', size: 16384, url: null, path: null, state: 'unavailable' }] }),
      mine('rra-img-then-file', 5, '截图和原文件一起发出来了', true, { attachments: [
        { id: 'rra-mix-1a', name: 'compact.png', category: 'image', mimeType: 'image/png', size: 8192, url: READ_RECEIPT_COMPACT_IMAGE, path: null },
        { id: 'rra-mix-1b', name: '原稿.fig', category: 'file', mimeType: 'application/octet-stream', size: 65536, url: null, path: '/tmp/source.fig' }] }),
      mine('rra-file-then-img', 6, '', false, { attachments: [
        { id: 'rra-mix-2a', name: '对照表.csv', category: 'text', mimeType: 'text/csv', size: 4096, url: null, path: '/tmp/table.csv' },
        { id: 'rra-mix-2b', name: 'compact-2.png', category: 'image', mimeType: 'image/png', size: 8192, url: READ_RECEIPT_COMPACT_IMAGE, path: null }] }),
    ];
  }
  if (kind === 'images') {
    return [
      mine('rra-image-text', 1, '用不完，真的用不完了，对应北京时间，今早重置的', true, { attachments: [
        { id: 'rra-img-1', name: 'status-card.png', category: 'image', mimeType: 'image/png', size: 18432, url: READ_RECEIPT_PREVIEW_IMAGE, path: null }] }),
      mine('rra-short-portrait', 2, '竖图效果', true, { attachments: [
        { id: 'rra-img-2', name: 'portrait.png', category: 'image', mimeType: 'image/png', size: 10240, url: READ_RECEIPT_PORTRAIT_IMAGE, path: null }] }),
      mine('rra-long-image', 3, '', false, { attachments: [
        { id: 'rra-img-3', name: 'long-page.png', category: 'image', mimeType: 'image/png', size: 32768, url: READ_RECEIPT_LONG_IMAGE, path: null }] }),
      mine('rra-multi-image', 4, '', true, { attachments: [
        { id: 'rra-img-4a', name: 'shot-1.png', category: 'image', mimeType: 'image/png', size: 8192, url: READ_RECEIPT_COMPACT_IMAGE, path: null },
        { id: 'rra-img-4b', name: 'shot-2.png', category: 'image', mimeType: 'image/png', size: 8192, url: READ_RECEIPT_COMPACT_IMAGE, path: null }] }),
      mine('rra-image-failed', 5, '', true, { attachments: [
        { id: 'rra-img-5', name: 'expired-preview.png', category: 'image', mimeType: 'image/png', size: 12288, url: null, path: null, state: 'unavailable' }] }),
      mine('rra-image-edited', 6, '补了一句说明并重新编辑过', true, {
        edited: true,
        revision: 2,
        attachments: [
          { id: 'rra-img-6', name: 'edited-card.png', category: 'image', mimeType: 'image/png', size: 8192, url: READ_RECEIPT_COMPACT_IMAGE, path: null },
        ],
      }),
    ];
  }
  return [
    mine('rra-file-only', 1, '', true, { attachments: [
      { id: 'rra-file-1', name: '发版说明-草稿.pdf', category: 'pdf', mimeType: 'application/pdf', size: 20480, url: null, path: '/tmp/release-notes.pdf' }] }),
    mine('rra-file-text', 2, '这是最新的变更清单，大家帮看下。', false, { attachments: [
      { id: 'rra-file-2', name: 'changelog.md', category: 'text', mimeType: 'text/markdown', size: 4096, url: null, path: '/tmp/changelog.md' }] }),
    mine('rra-image-text', 3, '用不完，真的用不完了，对应北京时间，今早重置的', true, { attachments: [
      { id: 'rra-img-1', name: 'status-card.png', category: 'image', mimeType: 'image/png', size: 18432, url: READ_RECEIPT_PREVIEW_IMAGE, path: null }] }),
    mine('rra-image-only', 4, '', false, { attachments: [
      { id: 'rra-img-2', name: 'preview-card.png', category: 'image', mimeType: 'image/png', size: 12288, url: READ_RECEIPT_PREVIEW_IMAGE, path: null }] }),
    mine('rra-image-thread', 5, '顺便附上截图，细节在话题里讨论。', true, {
      attachments: [
        { id: 'rra-img-3', name: 'thread-card.png', category: 'image', mimeType: 'image/png', size: 12288, url: READ_RECEIPT_PREVIEW_IMAGE, path: null },
      ],
      replyCount: 2,
      threadPreview: {
        replies: [
          { id: 'rrat-1', authorKind: 'user', authorBotId: null, authorName: 'Me', isSelf: true, text: '细节看这里', attachments: [], createdAt: T0 + 10 * MINUTE },
        ],
        responders: [{ id: 'rrat-1', authorKind: 'user', authorBotId: null, authorName: 'Me' }],
      },
    }),
  ];
}

function maskReceiptMessages() {
  const attribution = { self: { id: 'me', name: 'You', avatarUrl: null }, companion: { id: 'a', name: 'Aster', avatarUrl: null }, sourceMessageId: 'mk-peer' };
  const mask = (id: string, sequence: number, content: string, readByOthers: boolean) =>
    message({ id, sequence, isSelf: true, content, readByOthers, serverSequence: String(sequence), createdAt: T0 + sequence * MINUTE, maskAttribution: attribution });
  return [
    message({ id: 'mk-peer', sequence: 1, authorKind: 'user', isSelf: false, authorBotId: 'g', authorName: 'Ada', content: '周五评审前要确认哪些事？', serverSequence: '1', createdAt: T0 }),
    mask('mk-short-read', 2, '好的，已经处理完了。', true),
    mask('mk-short-sent', 3, '收到', false),
    mask('mk-long', 4, '先说结论：**需求文档**和**设计稿**都已经就绪，测试用例还在评审中。\n\n- 需求文档已更新到 v3\n- 设计稿已上传到共享目录\n- 测试用例等 QA 的评审意见\n\n如果周五之前 QA 还没有回复，我会在评审会上直接请他们当场确认。', true),
    message({ id: 'mk-own', sequence: 5, isSelf: true, content: '这条是我自己发的。', readByOthers: false, serverSequence: '5', createdAt: T0 + 5 * MINUTE }),
    mask('mk-corner-row', 6, '收到啦~', true),
  ];
}

function teammateReadMessages() {
  const mine = (id: string, sequence: number, content: string, readByOthers: boolean) =>
    message({ id, sequence, isSelf: true, content, readByOthers, serverSequence: String(sequence), createdAt: T0 + sequence * MINUTE });
  return [
    mine('tr-read', 1, '帮我整理一下周五评审前要确认的事。', true),
    mine('tr-sent', 2, '再补一条：设计稿也一起看。', false),
    mine('tr-mixed', 3, '评审会的结论我整理好了，大家看一下。', true),
  ];
}

function largeGroupReadMessages(withThread = false) {
  const mine = (id: string, sequence: number, content: string, readByOthers: boolean, extra: Record<string, unknown> = {}) =>
    message({ id, sequence, isSelf: true, content, readByOthers, serverSequence: String(sequence), createdAt: T0 + sequence * MINUTE, ...extra });
  return [
    mine('rrl-mixed', 1, '@Ada @Kai 帮确认一下发版说明，抄送群管理。', true, {
      mentions: { all: false, botIds: ['g', 'h'] },
      ...(withThread ? {
        replyCount: 2,
        threadPreview: {
          replies: [
            { id: 'rrl-t-peer', authorKind: 'user', authorBotId: 'g', authorName: 'Ada', isSelf: false, text: '我这边已核对主干改动，没问题。', attachments: [], createdAt: T0 + 2 * MINUTE },
            { id: 'rrl-t-self', authorKind: 'user', authorBotId: null, authorName: 'You', isSelf: true, text: '@Kai 补充了回滚预案，群管理也确认一下。', attachments: [], createdAt: T0 + 3 * MINUTE },
          ],
          responders: [{ id: 'rrl-t-peer', authorKind: 'user', authorBotId: 'g', authorName: 'Ada' }],
        },
      } : {}),
    }),
    mine('rrl-all-unread', 2, '@Kai 这个设计稿有空看一下。', true, { mentions: { all: false, botIds: ['h'] } }),
    mine('rrl-all-read', 3, '群公告已经同步到共享文档里了。', true),
    mine('rrl-legacy', 4, '旧版服务端仅返回已读总数的兼容回退。', true),
  ];
}

function reactionHoverMessages() {
  return [
    message({ id: 'hover-four', sequence: 1, authorKind: 'bot', authorBotId: 'a', authorName: 'Aster',
      content: 'Android 更新卡的评审已通过，可以准备发布了。', createdAt: T0,
      reactions: [{ emoji: '🎉', count: 4, me: true }] }),
    message({ id: 'hover-many', sequence: 2, authorKind: 'bot', authorBotId: 'b', authorName: 'Nova',
      content: 'Cindy 正式发布，感谢大家这段时间的反馈！', createdAt: T0 + MINUTE,
      reactions: [{ emoji: '🚀', count: 128, me: true }] }),
    message({ id: 'hover-stacked', sequence: 3, authorKind: 'bot', authorBotId: 'a', authorName: 'Aster',
      content: '新版已安装，可以新建会话试试。', createdAt: T0 + 2 * MINUTE,
      reactions: [{ emoji: '🎉', count: 12, me: true }, { emoji: '👍', count: 3, me: false }] }),
  ];
}

const reactionNames = ['Maya', 'Elena Park', 'Toby', 'Noah', '林小满', '陈恩泽', 'Alex Chen',
  'Mina Zhou', 'Kevin Wu', '王梓涵', '张嘉豪', '周明远'];

function fixtureReactors(data: GroupData, input: { messageId: string; emoji: string }) {
  const self = { actorId: 'me', isSelf: true, name: 'You', formerMember: false };
  if (!data.reactionHover) return { ok: true, reactors: [self] };
  const count = input.messageId === 'hover-many' ? 100 : input.messageId === 'hover-stacked' && input.emoji === '🎉' ? 12 : 4;
  const mine = input.emoji !== '👍';
  const reactors = Array.from({ length: count - Number(mine) }, (_, index) => ({
    actorId: `reactor-${index}`, isSelf: false,
    name: reactionNames[index] ?? `${reactionNames[index % reactionNames.length]} ${Math.floor(index / reactionNames.length) + 1}`,
    formerMember: index === 4,
  }));
  return { ok: true, reactors: mine ? [self, ...reactors] : reactors.slice(0, 3) };
}

function bubbleMessages(wrappedReactions = false) {
  const manyReactions = ['👍', '❤️', '😂', '🎉', '👀', '🙏', '✅', '🤔', '🔥', '👏', '🚀', '💯']
    .map((emoji) => ({ emoji, count: 1, me: false }));
  const sharedReply = {
    messageId: 'source-reply', threadRootId: 'source-root', status: 'available',
    authorKind: 'user', authorBotId: null, authorName: 'You', sharedByAuthor: true,
    content: '好', attachments: [], createdAt: T0 + 12 * MINUTE, edited: false, version: 1,
  };
  const ask = '周四发版前，把 Android 更新卡和伙伴群聊两个 PR 收口';
  const crash = '昨晚的崩溃上报一共 2 条，都来自旧版 0.1.60，新版没有复现。两份堆栈都停在图片解码那一步，我对比了两个版本的差异，0.1.61 已经限制了解码尺寸。';
  return [
    message({ id: 'q1', sequence: 1, isSelf: true, content: ask, createdAt: T0 }),
    message({
      id: 'a1', sequence: 2, authorKind: 'bot', authorBotId: 'a', authorName: 'Aster', createdAt: T0 + MINUTE,
      content: 'Android 更新卡那个 PR 的 review 已经处理完，现在等人审。',
      quote: { messageId: 'q1', authorName: 'You', authorKind: 'user', excerpt: ask, attachmentCount: 0, attachmentName: null, sequence: 1 },
      reactions: [{ emoji: '👍', count: 1, me: true }],
      replyCount: 5,
      threadPreview: { replies: [
        { id: 'r1', authorKind: 'user', authorBotId: null, authorName: 'You', isSelf: true, text: '截图我看过了，没问题', attachments: [], createdAt: T0 + 3 * MINUTE },
        { id: 'r2', authorKind: 'user', authorBotId: null, authorName: 'You', isSelf: true, text: '辛苦', attachments: [], createdAt: T0 + 4 * MINUTE },
      ], responders: [
        { id: 'r0a', authorKind: 'bot', authorBotId: 'a', authorName: 'Aster' },
        { id: 'r0b', authorKind: 'bot', authorBotId: 'b', authorName: 'Nova' },
        { id: 'r2', authorKind: 'user', authorBotId: null, authorName: 'You' },
      ] },
    }),
    message({ id: 'b1', sequence: 3, authorKind: 'bot', authorBotId: 'b', authorName: 'Nova', createdAt: T0 + 2 * MINUTE, content: crash }),
    message({
      id: 'b2', sequence: 4, authorKind: 'bot', authorBotId: 'b', authorName: 'Nova', createdAt: T0 + 3 * MINUTE,
      content: '剩下的 3 条 review 我开了个后台任务去修，修完告诉大家。',
      task: { state: 'started', title: '处理 #6458 剩余 review', meta: { v: 1, role: 'delegation-request', delegationId: 'd1' } },
    }),
    message({
      id: 'q2', sequence: 5, isSelf: true, createdAt: T0 + 9 * MINUTE, content: '@Nova 旧版那两条也记一下，发版说明里提一句',
      mentions: { all: false, botIds: wrappedReactions ? [] : ['b'] },
      quote: { messageId: 'b1', authorName: 'Nova', authorKind: 'bot', excerpt: crash, attachmentCount: 0, attachmentName: null, sequence: 3 },
      replyCount: 1,
      threadPreview: { replies: [
        { id: 'r3', authorKind: 'bot', authorBotId: 'b', authorName: 'Nova', text: '已经记下了', attachments: [], createdAt: T0 + 10 * MINUTE },
      ] },
    }),
    message({
      id: 'a2', sequence: 6, authorKind: 'bot', authorBotId: 'a', authorName: 'Aster', createdAt: T0 + 10 * MINUTE, content: '好',
      reactions: wrappedReactions ? manyReactions : ['👍', '🎉', '👀', '🙏'].map((emoji, i) => ({ emoji, count: i + 1, me: i === 0 })),
    }),
    message({
      id: 'q3', sequence: 7, isSelf: true, createdAt: T0 + 11 * MINUTE, content: '收到',
      replyCount: 3,
      threadPreview: { replies: [
        { id: 'r4', authorKind: 'bot', authorBotId: 'a', authorName: 'Aster', text: '好', attachments: [], createdAt: T0 + 12 * MINUTE },
        { id: 'r5', authorKind: 'bot', authorBotId: 'b', authorName: 'Nova', text: '已更新', attachments: [], createdAt: T0 + 13 * MINUTE },
        { id: 'r6', authorKind: 'user', authorBotId: null, authorName: 'You', isSelf: true, text: '谢谢', attachments: [], createdAt: T0 + 14 * MINUTE },
      ] },
      reactions: wrappedReactions ? manyReactions : ['❤️', '✅', '🚀'].map((emoji, i) => ({ emoji, count: i + 1, me: false })),
    }),
    message({
      id: 'q4', sequence: 8, isSelf: true, createdAt: T0 + 15 * MINUTE, content: '',
      threadShare: sharedReply, replyCount: 3,
      threadPreview: { replies: [
        { id: 'r7', authorKind: 'bot', authorBotId: 'a', authorName: 'Aster', text: '已记录', attachments: [], createdAt: T0 + 16 * MINUTE },
        { id: 'r8', authorKind: 'bot', authorBotId: 'b', authorName: 'Nova', text: '收到', attachments: [], createdAt: T0 + 17 * MINUTE },
        { id: 'r9', authorKind: 'user', authorBotId: null, authorName: 'You', isSelf: true, text: '谢谢', attachments: [], createdAt: T0 + 18 * MINUTE },
      ] },
    }),
    message({
      id: 'q5', sequence: 9, isSelf: true, createdAt: T0 + 19 * MINUTE, content: '',
      threadShare: sharedReply, reactions: manyReactions,
    }),
  ];
}

function narrowBubbleMessages() {
  return [
    message({
      id: 'nm1', sequence: 1, authorKind: 'user', isSelf: false, authorBotId: 'u-ming', authorName: 'mingzaily', createdAt: T0,
      content: '这几天我看日志都是更新 iPhone 端的，Android play 上还是 12.11 的',
    }),
    message({
      id: 'nm2', sequence: 2, authorKind: 'user', isSelf: false, authorBotId: 'u-ming', authorName: 'mingzaily', createdAt: T0 + MINUTE,
      content: '@Ask Cindy 看最近 PR，现在是不是在重点把 Electron 主进程往 apps/host 拆？',
      replyCount: 1,
      threadPreview: {
        replies: [{ id: 'nr1', authorKind: 'bot', authorBotId: 'a', authorName: 'Aster', text: '是的，正在分批迁移', attachments: [], createdAt: T0 + 2 * MINUTE }],
        responders: [{ id: 'nr1', authorKind: 'bot', authorBotId: 'a', authorName: 'Aster' }],
      },
    }),
    message({
      id: 'nm3', sequence: 3, authorKind: 'user', isSelf: false, authorBotId: 'u-ming', authorName: 'mingzaily', createdAt: T0 + 2 * MINUTE,
      content: '好的',
      reactions: [{ emoji: '👀', count: 1, me: false }],
    }),
    message({
      id: 'nm4', sequence: 4, authorKind: 'user', isSelf: false, authorBotId: 'u-jue', authorName: 'jue wang', createdAt: T0 + 4 * MINUTE,
      content: '才知道 cindy 还能有内置群',
      reactions: [{ emoji: '👀', count: 2, me: true }],
    }),
    message({
      id: 'nm5', sequence: 5, authorKind: 'user', isSelf: false, authorBotId: 'u-zoe', authorName: 'ZoeS-0928', createdAt: T0 + 6 * MINUTE,
      content: '这是一条比较长的跨行消息，用来测试极窄屏幕下整行铺满并且右上角有回应表情时的悬停避让效果。',
      reactions: [{ emoji: '👍', count: 3, me: false }],
    }),
    message({
      id: 'nm6', sequence: 6, isSelf: true, createdAt: T0 + 7 * MINUTE,
      content: '收到',
      readByOthers: true,
      reactions: [{ emoji: '❤️', count: 1, me: false }],
    }),
    message({
      id: 'nm7', sequence: 7, isSelf: true, createdAt: T0 + 8 * MINUTE,
      content: '窄屏下发一条普通本人消息，确认右上外角悬停浮层贴合且不溢出窗口边界。',
      readByOthers: true,
    }),
  ];
}

type Queue = 'running' | 'done' | 'long';
const QUEUE_ANSWERS = [
  '我倾向于改：群里会安静很多，也更省。',
  '同意。测试上要覆盖 @ 多位时按顺序回答，以及老群升级后只留一次说明。',
  '手机端也要跟上，不然两边看到的不一样。',
  '队列卡别太长，折起来就行。',
  '我没什么补充，按这个做。',
];
const QUEUE_CROWD = ['Aster', 'Nova', 'Mira', 'Orin', 'Pax', 'Quill', 'Rhea'].map((name, i) => ({ botId: 'abcdefg'[i]!, name }));
const queueMembers = (state: Queue) => QUEUE_CROWD.slice(0, state === 'long' ? 7 : 2);
const queueAnswered = (state: Queue) => (state === 'running' ? 1 : state === 'done' ? 2 : 5);

function arrangementMessages(state: Queue) {
  const ask = '群聊改成每条只有一位回答，大家讨论下？';
  return [
    message({ id: 'q1', sequence: 1, isSelf: true, content: ask, createdAt: T0 }),
    message({ id: 'p1-card', sequence: 2, kind: 'plan', planId: 'p1', isSelf: true, content: '', createdAt: T0 }),
    ...queueMembers(state).slice(0, queueAnswered(state)).map((member, i) => message({
      id: `${member.botId}1`, sequence: 3 + i, authorKind: 'bot', authorBotId: member.botId, authorName: member.name, planId: 'p1',
      createdAt: T0 + (i + 1) * MINUTE, content: QUEUE_ANSWERS[i] })),
  ];
}
function arrangementPlan(state: Queue) {
  const answered = queueAnswered(state);
  const members = queueMembers(state);
  return {
    id: 'p1', status: state === 'done' ? 'done' : state === 'long' ? 'waiting' : 'running', organizerBotId: 'a', organizerName: 'Aster',
    currentStep: state === 'long' ? answered - 1 : state === 'done' ? 1 : answered,
    kind: 'talk', canManage: true, canStop: true, workDir: null, branch: null, createdAt: T0, updatedAt: state === 'running' ? Date.now() - 30_000 : T0 + answered * MINUTE,
    steps: members.map((member, position) => ({ canStop: true,
      position, botId: member.botId, botName: member.name, task: '',
      status: position < answered ? 'done' : position === answered && state === 'running' ? 'running' : 'pending',
      resultMessageId: position < answered ? `${member.botId}1` : null,
    })),
  };
}
type Division = 'waiting' | 'auto';
const DIVISION_ASK = '把发版说明整理好：先列出这周合进去的改动，再写成给用户看的说明';
function divisionMessages() {
  return [
    message({ id: 'q1', sequence: 1, isSelf: true, content: DIVISION_ASK, createdAt: T0 }),
    message({ id: 'p2-card', sequence: 2, kind: 'plan', planId: 'p2', isSelf: true, content: '', createdAt: T0 }),
    message({ id: 'a1', sequence: 3, authorKind: 'bot', authorBotId: 'a', authorName: 'Aster', planId: 'p2', createdAt: T0 + 4 * MINUTE,
      content: '这周合进去 6 个改动：群聊分工入口回来了、仅 @ 模式不再误叫醒伙伴、负责人显示修好，另有 3 个小修复。' }),
  ];
}
function divisionPlan(state: Division) {
  const auto = state === 'auto';
  return {
    id: 'p2', status: auto ? 'running' : 'waiting', organizerBotId: 'a', organizerName: 'Aster', currentStep: auto ? 1 : 0,
    kind: 'work', canManage: true, canStop: true, canAdd: true, autoContinue: auto, workDir: null, branch: null,
    createdAt: T0, updatedAt: auto ? Date.now() - 40_000 : T0 + 4 * MINUTE,
    steps: [
      { position: 0, botId: 'a', botName: 'Aster', task: '列出这周合进去的改动', status: 'done', resultMessageId: 'a1' },
      { position: 1, botId: 'b', botName: 'Nova', task: '写成给用户看的发版说明', status: auto ? 'running' : 'pending', resultMessageId: null },
    ],
  };
}

const UNREAD = { a1: { count: 2, mentioned: true }, q3: { count: 1, mentioned: true }, q2: { count: 1, mentioned: false } } as Record<string, { count: number; mentioned: boolean }>;
const FOLLOWED = new Set(['q2']);
function threadSummaries() {
  const summary = (rootId: string, rootText: string, rootAuthorName: string, rootAuthorBotId: string | null, replyCount: number, last: [string, string, number]) => ({
    rootId, rootText, rootAuthorName, rootAuthorBotId, replyCount, unread: UNREAD[rootId] ?? { count: 0, mentioned: false }, following: FOLLOWED.has(rootId),
    lastReply: { authorName: last[0], text: last[1], createdAt: T0 + last[2] * MINUTE },
  });
  return [
    summary('a1', 'Android 更新卡那个 PR 的 review 已经处理完，现在等人审。', 'Aster', 'a', 5, ['Nova', '@You 周四上午 10 点前能合吗？', 20]),
    summary('q3', '收到', 'You', null, 3, ['Aster', '@You 发版清单里也补上了', 19]),
    summary('q2', '@Nova 旧版那两条也记一下，发版说明里提一句', 'You', null, 1, ['Nova', '已经记下了', 10]),
    summary('q4', '好', 'You', null, 3, ['You', '谢谢', 18]),
  ];
}

function groupFrom(data: GroupData) {
  const bubbles = data.reactionHover ? reactionHoverMessages() : data.narrowBubbles ? narrowBubbleMessages() : data.bubbles ? bubbleMessages(data.wrappedReactions) : null;
  const receipts = data.readReceipts ? (data.readReceiptsLargeGroup ? largeGroupReadMessages(Boolean(data.threadPanel)) : data.readReceiptsAttachments ? attachmentReadReceiptMessages(data.readReceiptsAttachments) : data.readReceiptsTeammates ? teammateReadMessages() : data.readReceiptsMask ? maskReceiptMessages() : readReceiptMessages(data.readReceiptsFill)) : null;
  const planKind = data.workMentioned ? 'work' : 'talk';
  return {
    id: 'fixture-group', supportsOwnedStop: true,
    name: data.name,
    replyMode: data.workMentioned ? 'mentioned' : 'all',
    speakingMode: 'auto',
    members: [...(data.settings ? [{ botId: '', actorId: 'me', actorKind: 'user', name: 'You', isSelf: true, isOwned: true, role: 'owner', avatar: '', avatarColor: 'gray', status: 'active' }] : []),
      ...(data.topicMode ? [
        { botId: 'self-human', actorId: 'self-human', actorKind: 'human', name: 'Nana', isSelf: true, isOwned: true, role: data.topicMode === 'managers-only' || data.topicMode === 'v2-slowmode' ? 'member' : 'owner', avatar: '', avatarColor: 'gray', status: 'active' },
        { botId: 'peer-human', actorId: 'peer-human', actorKind: 'human', name: 'Ada', isSelf: false, isOwned: false, role: 'owner', avatar: '', avatarColor: 'gray', status: 'active' },
      ] : []),
      ...data.members.map((member) => ({
      isOwned: !data.planningForeign && !(data.workReadonly && member.botId === 'b'), ...member,
      ...(data.settings ? { actorId: `bot-${member.botId}`, actorKind: 'bot', isOwned: true, role: 'member' } : {}),
      avatar: '',
      avatarColor: 'gray',
      status: 'active',
    }))],
    ...(data.settings ? { revision: 1 } : {}),
    organizerBotId: data.members[0]?.botId ?? null,
    projectDir: null,
    lastMessage: data.topicPreview ? { messageId: '40000000-0000-4000-8000-000000000002',
      threadRootId: null, authorKind: 'bot', authorName: 'Cindy', task: true,
      preview: '核对登录页跳转并补充测试结果，详细说明放在任务话题里', createdAt: Date.now() } : null,
    speakingBotIds: data.workState ? data.workParallel ? ['a', 'b'] : ['a'] : [],
    planningBotId: data.planningForeign ? 'a' : null,
    openPlan: data.workQueuedStep ? { id: 'queued-plan', kind: 'work', status: 'running', currentStep: 0, stepCount: 2, currentBotName: 'Aster', currentStepStatus: 'running' } : null,
    createdAt: 1,
    updatedAt: 1,
    plans: data.arrangement ? [{ ...arrangementPlan(data.arrangement), kind: planKind }] : data.division ? [divisionPlan(data.division)] : [],
    ...(data.division ? { openPlan: { id: 'p2', status: data.division === 'auto' ? 'running' : 'waiting', currentStep: data.division === 'auto' ? 1 : 0,
      stepCount: 2, currentBotName: data.division === 'auto' ? 'Nova' : 'Aster', currentStepStatus: data.division === 'auto' ? 'running' : 'done', kind: 'work' },
      singleSpeaker: true, autoContinue: data.division === 'auto' } : {}),
    ...(data.arrangement ? { openPlan: data.arrangement === 'long'
      ? { id: 'p1', status: 'waiting', currentStep: 4, stepCount: 7, currentBotName: 'Pax', currentStepStatus: 'done', kind: planKind }
      : data.arrangement === 'running' ? { id: 'p1', status: 'running', currentStep: 1, stepCount: 2, currentBotName: 'Nova', currentStepStatus: 'running', kind: planKind } : null,
      singleSpeaker: true } : {}),
    ...(data.bubbles || data.narrowBubbles || data.arrangement || data.division || data.readReceipts || data.planningForeign || data.topicMode ? { serverBacked: true } : {}),
    ...(data.topicMode ? {
      supportsTopicMode: true,
      supportsMessageDelete: true,
      ...(data.topicMode === 'v2-manager' || data.topicMode === 'v2-slowmode' ? {
        supportsTopicLock: true,
        supportsSlowmode: true,
        slowmodeSeconds: data.topicMode === 'v2-slowmode' ? 30 : 0,
        topicPostSlowmodeSeconds: data.topicMode === 'v2-slowmode' ? 60 : 0,
        chatModeChangedSeq: '2',
      } : {}),
      chatMode: 'topic' as const,
      topicPostPermission: data.topicMode === 'managers-only' ? ('managers' as const) : ('all' as const),
      replyMode: 'mentioned' as const,
      selfActorId: 'self-human',
    } : {}),
    ...(data.entryReadSequence ? { serverBacked: true, readSequence: data.entryReadSequence } : {}),
    ...(data.assistantDeviceWaits ? { serverBacked: true, assistantDeviceId: null, assistantSelfDeviceId: 'mac',
      assistantComputers: data.noAssistantComputers ? [] : [{ id: 'mac', name: 'MacBook Pro' }, { id: 'studio', name: 'Studio · A very long computer name for layout verification' }],
      assistantDeviceWaits: Array.from({ length: data.assistantDeviceWaits }, (_, i) => ({ executionId: `wait-${i}`, sourceMessageId: `m${i}`,
        requestText: '@Cindy 帮我把这周的周报整理一下，按项目分组，再列出下周的风险' })) } : {}),
    ...(data.readReceipts ? { supportsMessageReaders: true } : {}),
    ...(data.settings ? { autoContinue: false } : {}),
    ...(data.threadUnread ? { serverBacked: true, threads: threadSummaries() } : {}),
    messages: data.remoteLimits ? ['REMOTE_DEVICE_LIMIT', 'REMOTE_TOTAL_LIMIT'].map((runtimeFailureCode, i) =>
      message({ id: `limit-${i}`, sequence: i + 1, kind: 'notice', authorKind: 'system',
        authorBotId: data.members[i].botId, authorName: data.members[i].name, content: '',
        noticeCode: 'member-unavailable', runtimeFailureCode, createdAt: T0 + i * MINUTE })) : data.bodyAnswer ? bodyMessages() : data.arrangement ? arrangementMessages(data.arrangement) : data.division ? divisionMessages()
      : receipts ? receipts
      : data.topicMode === 'v2-manager' || data.topicMode === 'v2-slowmode' ? [
          message({
            id: 'legacy-1',
            sequence: 1,
            serverSequence: '1',
            entryMode: 'standard',
            authorKind: 'user',
            authorBotId: 'peer-human',
            authorName: 'Ada',
            isSelf: false,
            content: '切换前的老群普通消息：先把本周发版节奏同步一下，详细讨论留在旧串里。',
            replyCount: 1,
            threadPreview: {
              replies: [
                { id: 'lr1', authorKind: 'bot', authorBotId: 'a', authorName: 'Aster', isSelf: false, text: '历史普通消息下的已有话题回复仍可完整打开。', attachments: [], createdAt: T0 + MINUTE },
              ],
              responders: [
                { id: 'lr1', authorKind: 'bot', authorBotId: 'a', authorName: 'Aster', isSelf: false, text: '', attachments: [], createdAt: T0 + MINUTE },
              ],
            },
            createdAt: T0,
          }),
          message({
            id: 'mode-switch',
            sequence: 2,
            serverSequence: '2',
            authorKind: 'system',
            authorBotId: 'peer-human',
            authorName: 'Ada',
            isSelf: false,
            content: '',
            chatModeChange: { chatMode: 'topic', actorName: 'Ada' },
            createdAt: T0 + 2 * MINUTE,
          }),
          message({
            id: 't1',
            sequence: 3,
            serverSequence: '3',
            entryMode: 'topic',
            authorKind: 'user',
            authorBotId: 'peer-human',
            authorName: 'Ada',
            isSelf: false,
            title: '话题模式二期上线验收清单',
            content: '请核对慢速模式、锁帖解锁、老群分界线，以及打开右侧话题时左侧卡片的选中高亮状态。',
            replyCount: 2,
            canDelete: data.topicMode === 'v2-manager',
            canLock: data.topicMode === 'v2-manager',
            threadPreview: {
              replies: [
                { id: 'tr1', authorKind: 'bot', authorBotId: 'a', authorName: 'Aster', isSelf: false, text: '已核对 Desktop 端慢速倒计时与右侧栏选中态联动。', attachments: [], createdAt: T0 + 4 * MINUTE },
                { id: 'tr2', authorKind: 'user', authorBotId: 'self-human', authorName: 'Nana', isSelf: true, text: '收到，准备开始双主题视觉验收。', attachments: [], createdAt: T0 + 5 * MINUTE },
              ],
              responders: [
                { id: 'tr1', authorKind: 'bot', authorBotId: 'a', authorName: 'Aster', isSelf: false, text: '', attachments: [], createdAt: T0 + 4 * MINUTE },
                { id: 'tr2', authorKind: 'user', authorBotId: 'self-human', authorName: 'Nana', isSelf: true, text: '', attachments: [], createdAt: T0 + 5 * MINUTE },
              ],
            },
            createdAt: T0 + 3 * MINUTE,
          }),
          message({
            id: 't2',
            sequence: 4,
            serverSequence: '4',
            entryMode: 'topic',
            authorKind: 'user',
            authorBotId: 'self-human',
            authorName: 'Nana',
            isSelf: true,
            title: '已结案：周四发版窗口冻结',
            content: '发版窗口已关闭，本话题已锁定为只读归档，管理员可随时重新解锁继续补充。',
            replyCount: 1,
            locked: true,
            lockedBy: 'peer-human',
            lockedAt: T0 + 8 * MINUTE,
            canDelete: true,
            canLock: data.topicMode === 'v2-manager',
            threadPreview: {
              replies: [
                { id: 'tr3', authorKind: 'user', authorBotId: 'peer-human', authorName: 'Ada', isSelf: false, text: '全部回归通过，结案锁帖。', attachments: [], createdAt: T0 + 7 * MINUTE },
              ],
              responders: [
                { id: 'tr3', authorKind: 'user', authorBotId: 'peer-human', authorName: 'Ada', isSelf: false, text: '', attachments: [], createdAt: T0 + 7 * MINUTE },
              ],
            },
            createdAt: T0 + 6 * MINUTE,
          }),
        ]
      : data.topicMode ? [
          message({
            id: 't1',
            sequence: 1,
            authorKind: 'user',
            authorBotId: 'peer-human',
            authorName: 'Ada',
            isSelf: false,
            title: 'Cindy 云主机已开放：让任务在云端继续跑',
            content: [
              '各位同学好：',
              '',
              'Cindy 云主机现已面向内部开放。跑脚本、批量处理文件、生成报表，或临时搭个测试环境，都可以交给云主机——合上工作电脑后，云端任务也能继续运行。',
              '',
              '**可以用来做什么**',
              '',
              '- **跑耗时任务**：批量处理文件、汇总数据、生成报表',
              '- **搭建临时测试环境**：验证脚本、调试工具、演示原型',
              '- **执行日常自动化**：定期生成内部报表，运行经授权的数据处理任务',
              '- **跨端随时续接**：电脑端发起任务，手机端实时跟进进展并审阅结果',
              '',
              '有使用问题或建议可以直接回复这个话题，我们统一在这个话题里集中答疑与记录迭代计划。',
            ].join('\n'),
            reactions: [
              { emoji: '👏', count: 12, me: true },
              { emoji: '👍', count: 5, me: false },
            ],
            replyCount: 2,
            canDelete: true,
            threadPreview: {
              replies: [
                { id: 'tr1', authorKind: 'bot', authorBotId: 'a', authorName: 'Aster', isSelf: false, text: '已核对 Desktop 端打包与自动更新链路，全部通过。', attachments: [], createdAt: T0 + 2 * MINUTE },
                { id: 'tr2', authorKind: 'user', authorBotId: 'self-human', authorName: 'Nana', isSelf: true, text: '收到，移动端我这边补完最后两条单测就贴过来。', attachments: [], createdAt: T0 + 4 * MINUTE },
              ],
              responders: [
                { id: 'tr1', authorKind: 'bot', authorBotId: 'a', authorName: 'Aster', isSelf: false, text: '', attachments: [], createdAt: T0 + 2 * MINUTE },
                { id: 'tr2', authorKind: 'user', authorBotId: 'self-human', authorName: 'Nana', isSelf: true, text: '', attachments: [], createdAt: T0 + 4 * MINUTE },
              ],
            },
            createdAt: T0,
          }),
          message({
            id: 't2',
            sequence: 2,
            authorKind: 'user',
            authorBotId: 'self-human',
            authorName: 'Nana',
            isSelf: true,
            title: '周五设计评审议题收集',
            content: '大群话题模式的卡片流、长文折叠和深浅色对比度已经更新，欢迎直接点进话题提意见。',
            replyCount: 0,
            canDelete: true,
            createdAt: T0 + 10 * MINUTE,
          }),
        ]
      : bubbles ? bubbles
        .filter(m => !data.threadRowHit || m.id === 'a1' || m.id === 'q2')
        .map(m => (data.threadUnread && UNREAD[m.id as string] ? { ...m, threadUnread: UNREAD[m.id as string] } : m))
      : Array.from({ length: data.messages }, (_, i) => ({
      id: `m${i}`,
      ...(data.entryReadSequence ? { isSelf: false } : {}),
      sequence: i + 1,
      kind: 'message',
      authorKind: 'user',
      authorBotId: null,
      authorName: '',
      content: data.workState ? ["帮我检查群聊里的工作状态和任务入口。", "这是执行开始后补充的一条消息。"][i % 2] : `Layout message ${i + 1}`,
      mentions: { all: false, botIds: [] },
      noticeCode: null,
      planId: null,
      attachments: [],
      createdAt: data.workState ? Date.now() - 90_000 + i * 60_000 : 1700000000000 + i,
    })),
    hasMoreBefore: false,
    round: data.planningForeign ? { canStop: true, status: 'running', canContinue: false,
      speakers: [{ botId: 'a', sessionId: null, activity: 'planning', isSelfRequested: true }] }
      : data.workState ? { canStop: data.canStop, status: 'running', speakers: [{ botId: 'a', executionId: 'fixture-execution', requesterName: data.workRequesterNames?.[0], isSelfRequested: true, timelineAt: Date.now() - 83_000, sessionId: data.workRemote || data.workState === 'unknown' || data.workState === 'queued' ? null : 'fixture-work', activity: data.workQueuedStep ? 'step' : 'reply', executionStatus: data.workState === 'queued' ? 'queued' : data.workState === 'waiting' ? 'needs_input' : 'running', startedAt: data.workNoStart ? undefined : Date.now() - 83_000, stopping: data.workState === 'stopping' },
      ...(data.workParallel ? [{ botId: 'b', executionId: 'fixture-second', requesterName: data.workRequesterNames?.[1], isSelfRequested: !data.workReadonly, timelineAt: Date.now() - 20_000, sessionId: 'fixture-second-work', activity: 'reply', startedAt: Date.now() - 20_000, stopping: !!data.workLastStopping, executionStatus: data.workLastStopping ? 'stopping' : 'running' }] : [])], canContinue: false }
      : { status: 'idle', speakers: [], canContinue: false },
  };
}

void mountPage({
  route: '/bots/groups/fixture-group' + (ctx.data.direct ? '?conversationKind=direct' : ''),
  host: (ctx) => {
    const data = ctx.data as unknown as GroupData;
    if (data.reactionRecents) setDataOwnerGeneration('fixture-account');
    if (data.controlled) {
      acknowledgeNewDevices('fixture-account', ['fixture']);
      subscription('dismissDeviceStatus')(closeDeviceStatusModal);
    }
    let group = { ...groupFrom(data), ...(data.planRead ? { serverBacked: true, historyRevision: 'fixture-live', organizerBotId: 'b' } : {}) };
    if (data.topicMode && data.entryReadSequence) {
      const followUps = Array.from({ length: Math.max(0, data.messages - group.messages.length) }, (_, i) => {
        const sequence = group.messages.length + i + 1;
        return message({ id: 't' + sequence, sequence, authorKind: 'bot', authorBotId: 'a', authorName: 'Aster',
          isSelf: false, content: 'Follow-up ' + sequence, createdAt: T0 + (sequence + 8) * MINUTE });
      });
      group.messages = [message({ id: 't1', sequence: 1, authorKind: 'bot', authorBotId: 'a', authorName: 'Aster',
        isSelf: false, title: 'Weekly report', content: Array.from({ length: 80 }, (_, i) => 'Paragraph ' + (i + 1)).join('\n\n'), createdAt: T0 }),
        ...group.messages.slice(1), ...followUps];
    }
    if (data.effortFailure) {
      Object.assign(group, {
        serverBacked: true,
        messages: [message({ id: 'ask', sequence: 1, isSelf: true, title: 'Design review', content: '@Nova', createdAt: T0 })],
        executionFailures: [{ executionId: 'attempt', epoch: 1, sourceMessageId: 'ask', botId: 'b', botName: 'Nova',
          code: 'RUNTIME_ERROR', planId: null, updatedAt: T0 + MINUTE,
          localDiagnostic: { stage: 'dispatch', errorCode: 'BOT_EFFORT_UNSUPPORTED', recordedAt: T0 + MINUTE,
            summary: 'The selected reasoning effort is not supported by this model.' } }],
      });
    }
    if (data.modelFailures) {
      Object.assign(group, {
        serverBacked: true,
        messages: [
          message({ id: 'ask', sequence: 1, isSelf: true, content: '@Cindy', createdAt: T0 }),
          message({ id: 'legacy', sequence: 2, kind: 'notice', authorKind: 'system', authorName: 'Cindy', content: '',
            runtimeFailureCode: 'MODEL_UNAVAILABLE', noticeCode: 'member-failed', createdAt: T0 + MINUTE }),
        ],
        executionFailures: data.members.map(({ botId, name }) => ({ executionId: botId, epoch: 1, sourceMessageId: 'ask',
          botId, botName: name, code: 'MODEL_UNAVAILABLE', planId: null, updatedAt: T0 + MINUTE })),
      });
    }
    if (data.threadWork) {
      group.round = { status: 'running', canContinue: false, speakers: [
        { botId: 'a', executionId: 'thread-a', sourceMessageId: 'reply-a', threadRootId: 'a1', timelineAt: T0 + 3.5 * MINUTE, sessionId: null, activity: 'reply', executionStatus: 'needs_input' },
        { botId: 'b', executionId: 'thread-b', sourceMessageId: 'reply-b', threadRootId: 'q4', sessionId: null, activity: 'reply', executionStatus: 'queued' },
      ] };
    }
    if (data.threadWork) {
      Object.assign(group, { canStopAll: data.canStop !== false });
      Object.assign(group.round, { othersActive: true, canStop: data.canStop });
    }
    if (data.threadWorkTall) {
      group.round.speakers.push(...Array.from({ length: 18 }, (_, index) => ({
        botId: 'a', executionId: `long-thread-${index}`, sourceMessageId: `long-source-${index}`,
        threadRootId: 'a1', sessionId: null, activity: 'reply', executionStatus: 'needs_input',
      })));
    }
    let planReadHeld = false;
    const planReads: Array<() => void> = [];
    if (data.planRead) {
      window.addEventListener('fixture-plan-hold', () => { planReadHeld = true; }, { once: true });
      window.addEventListener('fixture-plan-ready', () => {
        const ready = groupFrom({ ...data, arrangement: 'running', workMentioned: data.planRead === 'work' });
        group = { ...ready, historyRevision: 'fixture-live', organizerBotId: 'b',
          plans: data.planRead === 'missing' ? [] : ready.plans.map(plan => ({ ...plan, organizerBotId: 'b', organizerName: 'Nova' })),
          ...(data.planRead === 'missing' ? { openPlan: null } : {}) };
        planReadHeld = false;
        for (const finish of planReads.splice(0)) finish();
      }, { once: true });
    }
    if (data.processRecord) {
      Object.assign(group, { serverBacked: true, members: group.members.map(member => ({ ...member, isOwned: !data.processOtherOwner, homeDeviceId: 'fixture-mac' })),
        messages: [message({ id: 'process-answer', sequence: 1, authorKind: 'bot', authorBotId: 'a', authorName: 'Aster',
          content: '任务与 PR 的进展已整理，以下是需要跟进的事项。', createdAt: T0,
          process: { groupId: group.id, executionId: 'fixture-completed', sessionId: 'fixture-lane', clientId: 'fixture-source', durationMs: 47000 } })] });
    }
    if (data.workRemote) applyRemoteSessionActivity('fixture-mac', { sessionId: 'fixture-work', phase: 'running', workingPhase: 'testing', compactDetail: '正在运行群聊回归检查', attention: false });
    let following = false;
    const followThread = async (input: { following: boolean }) => {
      following = input.following;
      return { ok: true, following };
    };
    const thread = async (input: { rootId: string }) => {
      if (data.threadFocusReturn) return {
        ok: true, following, hasMore: false,
        root: message({ id: input.rootId, sequence: 1, authorName: 'Nana', content: '本周项目进度', createdAt: T0 }),
        replies: Array.from({ length: 40 }, (_, i) => message({
          id: 'reply-' + i, sequence: i + 2, threadRootId: input.rootId, authorName: 'Aster',
          content: '进度更新 ' + (i + 1) + (i === 39 ? ' · 最新回复' : i === 4 ? ' · 历史定位' : ''),
          createdAt: T0 + (i + 1) * MINUTE,
        })),
      };
      if (data.topicPreview) return { ok: true, root: message({ id: input.rootId, content: '请核对这次问题的描述。' }),
        replies: [message({ id: group.lastMessage!.messageId, threadRootId: input.rootId, authorName: 'Cindy', content: group.lastMessage!.preview })], hasMore: false, following: false };
      const root = group.messages.find(m => m.id === input.rootId);
      const replies = ((root?.threadPreview as { replies?: Array<Record<string, unknown>> } | undefined)?.replies ?? []).map((reply, index) => message({
        id: reply.id, sequence: 100 + index, threadRootId: input.rootId, authorKind: reply.authorKind, authorBotId: reply.authorBotId,
        authorName: reply.authorName, isSelf: reply.isSelf, content: reply.text, createdAt: reply.createdAt,
      }));
      const receipts = (data as GroupData).readReceipts;
      const marked = receipts ? replies.map((reply, index) => ({
        ...reply,
        readByOthers: data.readReceiptsLargeGroup ? reply.isSelf === true : index === 0,
        serverSequence: String(100 + index),
      })) : replies;
      return { ok: true, root: receipts ? { ...root, readByOthers: true } : root, replies: marked, hasMore: false, following };
    };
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
      onSelectionContextMenuAddToChat: subscription('selection-context-menu'),
      agentIsland: { onSessionActivity: subscription('sessionActivity') },
      localDb: {
        sessions: { get: async (id: string) => ({ id, agentKind: 'claude', sdkSessionId: null }) },
        messages: { list: async () => [] },
      },
      maker: {
        getPendingInteractions: async () => [],
        getCompanionCloudState: async () => ({ enabled: !!data.workRemote, selfDeviceId: null, humanActorId: null, actors: data.workRemote ? [{ id: 'a', externalId: 'a', name: 'Aster', avatar: null, homeDeviceId: 'fixture-mac', homeDevice: { deviceId: 'fixture-mac', name: 'Mac Studio', online: true, remoteControlEnabled: true, isSelf: false } }] : [], demotedBotIds: [] }),
        onCompanionCloudChanged: subscription('companionCloudChanged'),
        polishWorkingStatus: async () => null,
        listBotGroups: async () => ({ ok: true, groups: (ctx.data as unknown as GroupData).settings ? [group] : [] }),
        getBotGroup: async (_id, options = {}) => {
          if (data.unreadBacklog) {
            const messages = options.afterSequence === undefined ? group.messages.slice(-100)
              : group.messages.filter(row => BigInt(row.sequence) > BigInt(options.afterSequence!)).slice(0, options.limit);
            return { ok: true, group: { ...group, messages, hasMoreBefore: true,
              forwardCursor: messages.length === options.limit ? String(messages.at(-1)!.sequence) : null,
              readSequence: data.entryReadSequence,
              serverUnread: { count: group.messages.length - Number(data.entryReadSequence), mentioned: false } } };
          }
          if (planReadHeld) return new Promise(resolve => { planReads.push(() => resolve({ ok: true, group })); });
          return { ok: true, group };
        },
        onBotGroupChanged: subscription('botGroupChanged'),
        sendBotGroupMessage: data.sendStatus ? (input: { text: string; title?: string; clientId: string }) => new Promise((resolve) => {
          window.addEventListener('fixture-send-receipt', (event) => {
            if ((event as CustomEvent).detail === 'failed') {
              resolve({ ok: false, errorCode: 'SEND_FAILED', message: 'Fixture send failed' });
              return;
            }
            const id = `sent-${input.clientId}`;
            group.messages = [...group.messages, message({ id, sequence: group.messages.length + 1,
              ...(input.title ? { title: input.title } : {}),
              authorName: 'You', content: input.text, createdAt: Date.now(), isSelf: true }) as (typeof group.messages)[number]];
            resolve({ ok: true, messageId: id });
          }, { once: true });
        }) : data.topicMode === 'open' || data.topicMode === 'v2-manager' || data.topicMode === 'v2-slowmode' ? async (input: { text: string; title?: string; clientId: string }) => {
          const id = `sent-${input.clientId}`;
          group.messages = [...group.messages, message({ id, sequence: group.messages.length + 1, serverSequence: String(group.messages.length + 1), entryMode: 'topic',
            ...(input.title ? { title: input.title } : {}),
            content: input.text, createdAt: Date.now(), isSelf: true, canDelete: true, canLock: data.topicMode === 'v2-manager' }) as (typeof group.messages)[number]];
          return { ok: true, messageId: id };
        } : forbid('maker.sendBotGroupMessage'),
        stopBotGroupRound: data.threadWork ? async (_groupId: string, scope?: string) => {
          document.body.dataset.fixtureStopScope = scope ?? 'mine';
          return { ok: true };
        } : forbid('maker.stopBotGroupRound'),
        chatServer: {
          reactors: async () => ({ ok: true, reactors: [{ actorId: 'me', isSelf: true, name: 'You', formerMember: false }] }),
          reactorsPage: async (input: { messageId: string; emoji: string }) => fixtureReactors(data, input),
          readers: async (input: { messageId: string }) => {
            if (input.messageId === 'tr-read') return { ok: true, readers: { messageId: input.messageId, eligibleCount: 2, readCount: 2, listed: true,
              readers: [{ actorId: 'a', name: 'Aster', readAt: null, formerMember: false }, { actorId: 'b', name: 'Nova', readAt: null, formerMember: false }] } };
            if (input.messageId === 'tr-mixed') return { ok: true, readers: { messageId: input.messageId, eligibleCount: 3, readCount: 2, listed: true,
              readers: [{ actorId: 'g', name: 'Ada', readAt: T0 + 5 * MINUTE, formerMember: false }, { actorId: 'a', name: 'Aster', readAt: null, formerMember: false }] } };
            if (input.messageId === 'tr-sent') return { ok: true, readers: { messageId: input.messageId, eligibleCount: 2, readCount: 0, listed: true, readers: [] } };
            if (input.messageId === 'rr-list' || input.messageId === 'rrl-legacy') return { ok: true, readers: { messageId: input.messageId, eligibleCount: 180, readCount: 37, listed: false, readers: [] } };
            if (input.messageId === 'rrl-mixed') return { ok: true, readers: { messageId: input.messageId, eligibleCount: 180, readCount: 37, listed: false, readers: [],
              relevant: {
                readers: [
                  { actorId: 'g', name: 'Ada', readAt: T0 + 5 * MINUTE, formerMember: false },
                  { actorId: 'c', name: 'Leo', readAt: T0 + 6 * MINUTE, formerMember: false },
                ],
                unread: [
                  { actorId: 'h', name: 'Kai', readAt: null, formerMember: false },
                  { actorId: 'd', name: 'Mira', readAt: null, formerMember: false },
                ],
              } } };
            if (input.messageId === 'rrl-all-unread') return { ok: true, readers: { messageId: input.messageId, eligibleCount: 180, readCount: 12, listed: false, readers: [],
              relevant: {
                readers: [],
                unread: [
                  { actorId: 'h', name: 'Kai', readAt: null, formerMember: false },
                  { actorId: 'c', name: 'Leo', readAt: null, formerMember: false },
                ],
              } } };
            if (input.messageId === 'rrl-all-read') return { ok: true, readers: { messageId: input.messageId, eligibleCount: 180, readCount: 84, listed: false, readers: [],
              relevant: {
                readers: [
                  { actorId: 'g', name: 'Ada', readAt: T0 + 5 * MINUTE, formerMember: false },
                  { actorId: 'c', name: 'Leo', readAt: T0 + 7 * MINUTE, formerMember: false },
                ],
                unread: [],
              } } };
            if (input.messageId === 'rrl-t-self') return { ok: true, readers: { messageId: input.messageId, eligibleCount: 180, readCount: 19, listed: false, readers: [],
              relevant: {
                readers: [
                  { actorId: 'g', name: 'Ada', readAt: T0 + 6 * MINUTE, formerMember: false },
                ],
                unread: [
                  { actorId: 'h', name: 'Kai', readAt: null, formerMember: false },
                  { actorId: 'c', name: 'Leo', readAt: null, formerMember: false },
                  { actorId: 'd', name: 'Mira', readAt: null, formerMember: false },
                ],
              } } };
            const readers = input.messageId === 'rr-many' || input.messageId === 'mk-long'
              ? ['g', 'h', 'c', 'd'].map((actorId, index) => ({ actorId, name: ['Ada', 'Kai', 'Leo', 'Mira'][index]!, readAt: T0 + (5 + index) * MINUTE, formerMember: false }))
              : input.messageId.endsWith('short-sent') ? [] : [{ actorId: 'g', name: 'Ada', readAt: T0 + 5 * MINUTE, formerMember: false }];
            return { ok: true, readers: { messageId: input.messageId, eligibleCount: 6, readCount: readers.length, listed: true, readers } };
          },
          react: data.reactionRecents ? async () => ({ ok: true })
            : data.reactionMotion ? async () => ({ ok: false, errorCode: 'SERVICE_ERROR' }) : forbid('maker.chatServer.react'),
          ownedBots: async () => ({ ok: true, bots: [] }),
          manage: data.unreadBacklog ? async input => {
            if (input.action.type !== 'read') return forbid('maker.chatServer.manage')();
            return { ok: true };
          } : data.topicMode === 'v2-manager' ? async (input: { action?: { type?: string; messageId?: string; locked?: boolean } }) => {
            if (input.action?.type === 'lockTopic' && input.action.messageId) {
              group.messages = group.messages.map(m => m.id === input.action?.messageId
                ? { ...m, locked: Boolean(input.action.locked), lockedAt: input.action.locked ? Date.now() : undefined, lockedBy: input.action.locked ? 'self-human' : undefined }
                : m);
              (window as unknown as { __uiPage?: { emit?: (name: string, payload: unknown) => void } }).__uiPage?.emit?.('botGroupChanged', { groupId: group.id });
              return { ok: true };
            }
            return { ok: true };
          } : forbid('maker.chatServer.manage'),
          ...(data.topicMode === 'v2-slowmode' ? {
            reply: async (input: { rootId: string; text: string; clientId: string }) => {
              const target = group.messages.find(m => m.id === input.rootId);
              if (target) {
                const preview = (target.threadPreview as { replies?: Array<Record<string, unknown>>; responders?: Array<Record<string, unknown>> } | undefined) ?? { replies: [], responders: [] };
                const nextReply = { id: `rep-${input.clientId}`, authorKind: 'user', authorBotId: 'self-human', authorName: 'Nana', isSelf: true, text: input.text, attachments: [], createdAt: Date.now() };
                target.threadPreview = {
                  replies: [...(preview.replies ?? []), nextReply],
                  responders: preview.responders ?? [],
                };
                target.replyCount = Number(target.replyCount ?? 0) + 1;
              }
              return { ok: true, messageId: `rep-${input.clientId}` };
            },
          } : {}),
          ...(data.threadPanel || data.readReceipts || data.topicPreview || data.topicMode ? { thread, followThread } : {}),
          ...(data.sharePending ? { shareToMain: () => new Promise(() => {}) } : {}),
        },
        updateBotGroup: forbid('maker.updateBotGroup'),
      },
      deviceLink: {
        listDevices: async () => ({ devices: [] }),
        subscribe: async () => undefined,
        unsubscribe: async () => undefined,
        onStatusChanged: subscription('deviceLinkStatus'),
        onPresenceChanged: subscription('deviceLinkPresence'),
        onResponsivenessChanged: subscription('deviceLinkResponsiveness'),
        onControlTargetChanged: subscription('deviceLinkControlTarget'),
        ...(data.controlled ? { onDeviceDirectoryInvalidated: subscription('deviceDirectoryInvalidated') } : {}),
        invoke: async (_device: string, _channel: string, args: Array<{ ref?: { collectionId?: string } }>) => _channel === 'local-db:messages:around-client-id' ? data.processUnavailable ? Promise.reject(new Error('Process unavailable')) : (data.processEmpty || data.processVariant ? [
          { clientId: 'fixture-source', role: 'user', content: 'Request' },
          { clientId: 'fixture-end', role: 'assistant', content: 'Result', agentMeta: { assistantPhase: 'final_answer', turnCompleted: true } },
          ...(data.processVariant === 'late' ? [{ clientId: 'fixture-late', role: 'thinking', content: 'Hidden reasoning' }] : []),
        ] : [
          { clientId: 'fixture-source', role: 'user', content: 'Request' },
          { clientId: 'fixture-thought', role: 'thinking', content: 'Hidden reasoning' },
          { clientId: 'fixture-note', role: 'assistant', content: '我先核对任务的最近进展，再看未完成 PR 的阻塞点。', agentMeta: { assistantPhase: 'commentary' } },
          { clientId: 'fixture-tool', role: 'tool_use', content: { toolName: 'Read', toolUseId: 'fixture-tool', input: { file_path: '/repo/tasks.md' } } },
          { clientId: 'fixture-result', role: 'tool_result', toolUseId: 'fixture-tool', content: 'Task records' },
          { clientId: 'fixture-note2', role: 'assistant', content: '已经继续获取任务信息，接下来核对未完成 PR 的当前状态。', agentMeta: { assistantPhase: 'commentary' } },
          { clientId: 'fixture-end', role: 'assistant', content: 'Result', agentMeta: { turnCompleted: true } },
        ]).map(row => ({ ...row, agentMeta: { ...row.agentMeta, botPrivateReply: true, botGroupLane: true } })) : args[0]?.ref?.collectionId === 'bot-groups' ? {
          ref: { collectionId: 'bot-groups', kind: 'bot-group', id: group.id },
          blocks: [{ primitive: 'bot-group-chat', data: { ...group, round: { ...group.round, speakers: [{ ...group.round.speakers[0], sessionId: 'fixture-work' }] } } }],
        } : { blocks: [] },
        onRemotePush: subscription('remotePush'),
        getState: async () => ({ controlledBy: [] }),
        onControlledState: subscription('controlledState'),
        revoke: forbid('deviceLink.revoke'),
      },
    };
  },
  render: (ctx) => {
    const data = ctx.data as unknown as GroupData;
    if (data.threadFocusReturn) return <ThreadFocusReturn />;
    const sidebar = data.controlled && data.sidebar ? (
      <div className="mt-auto flex justify-end p-3"><DeviceConnectionIndicator variant="sidebar" /></div>
    ) : data.topicPreview ? <TopicPreviewSidebar data={data} /> : data.sidebar ? <div className="p-5">{data.workState ? <BotGroupSidebarRow
      group={groupFrom(data) as BotGroupSummary} bots={[]} islandActivity={new Map()}
      now={Date.now()} selected={true} onOpenGroup={() => undefined}
    /> : null}</div> : undefined;
    const subject = (
      <div
        className={data.paneWidth ? 'h-full min-h-0 shrink-0 border-r border-[var(--border-default)]' : 'min-h-0 flex-1'}
        style={data.paneWidth ? { width: data.paneWidth } : undefined}
        data-ui-page-subject
      >
        {data.replyComposer ? <div className="flex h-full flex-col justify-end">
          <BotGroupComposer groupId="fixture-group" draftKey="fixture-reply" mode="thread"
            members={[]} running={false} sendReply={forbid('sendReply')} />
        </div> : <Routes>
          <Route path="/bots/groups/:groupId" element={<>
            {data.entryReadSequence ? <Link hidden data-testid="leave-group" to="/session/fixture" /> : null}
            <BotGroupChatView />
          </>} />
          <Route path="/session/fixture" element={<Link data-testid="return-group" to="/bots/groups/fixture-group">Group</Link>} />
        </Routes>}
      </div>
    );
    const headerIndicator = data.controlled && !data.sidebar;
    return (
      <>
        <AppFrame sidebar={sidebar} header={!headerIndicator}>
          {headerIndicator ? (
            <ContentHeaderSlot sidebarVisible={false} showCollapsedActions isSidebarRail={false} rightSidebarAvailable={false}
              trailing={<DeviceConnectionIndicator variant="header" className="mr-1" />}>
              {subject}
            </ContentHeaderSlot>
          ) : subject}
        </AppFrame>
        {data.controlled ? <DeviceStatusRequest /> : null}
        {data.workState && !data.workRemote ? <SeedProcessNotes /> : null}
        {data.settings ? <OpenSettings /> : null}
      </>
    );
  },
});

function DeviceStatusRequest() {
  const modal = useDeviceStatusModalState();
  return modal.open ? <output hidden data-device-status-tab={modal.tab} /> : null;
}

function OpenSettings() {
  const [, setSearchParams] = useSearchParams();
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    refreshBotGroups();
    setSearchParams({ [BOT_GROUP_SETTINGS_PARAM]: '1' }, { replace: true });
  }, [setSearchParams]);
  return <BotGroupSettingsDrawer />;
}

function SeedProcessNotes() {
  useEffect(() => {
    let id = 0;
    if (!crypto.randomUUID) Object.defineProperty(crypto, 'randomUUID', { configurable: true,
      value: () => `00000000-0000-4000-8000-${String(++id).padStart(12, '0')}` });
    for (const text of ['我先核对任务的最近进展，再看未完成 PR 的阻塞点。', '已经找到需要跟进的两项工作，正在核对当前状态。']) {
      makerChatStore.__applyStreamEventForTest('fixture-work', { type: 'text', source: 'codex', data: { text, isFinal: true, phase: 'commentary' } });
    }
    return () => makerChatStore.purgeSession('fixture-work');
  }, []);
  return null;
}


function ThreadFocusReturn() {
  const [state, setState] = useState(() => hydrateGroupThreadTabState({
    groupId: 'fixture-group', rootId: 'topic', focusMessageId: 'reply-4', focusNonce: 1,
  }));
  return <AppFrame header={false}><Routes>
    <Route path="/bots/groups/:groupId" element={<>
      <Link hidden data-testid="leave-group" to="/session/fixture" />
      <GroupThreadTabBody state={state} ctx={{
        tabId: 'topic', sessionId: botGroupSidebarSessionId(state.groupId), workdir: '', remoteHostId: null,
        patchState: patch => setState(prev => hydrateGroupThreadTabState({ ...prev, ...patch as object })),
        onVisibilityChange: () => () => {}, setCloseInterceptor: () => () => {},
      }} />
    </>} />
    <Route path="/session/fixture" element={<Link data-testid="return-group" to="/bots/groups/fixture-group">Group</Link>} />
  </Routes></AppFrame>;
}

function TopicPreviewSidebar({ data }: { data: GroupData }) {
  const navigate = useNavigate();
  return <div className="p-2"><BotGroupSidebarRow group={groupFrom(data) as BotGroupSummary}
    bots={[]} islandActivity={new Map()} now={Date.now()} selected={true}
    onOpenGroup={(id) => navigate(`/bots/groups/${id}`)} /></div>;
}
