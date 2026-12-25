import { useState } from 'react';
import { ctx, forbid, mountPage, subscription } from '../../ui-page/harness';
import { ChatThreadPanel } from '../../../src/renderer/features/bots/ChatThreadPanel';
import type { BotGroupDetail } from '../../../src/shared/botGroupChat';
import { getDefaultVoiceInputSettings } from '../../../src/shared/voiceInputData';

const PAGE = 50;
const data = ctx.data as { replies: number; readMs: number; lateMs: number; cachedTo?: number };
const hasImage = (index: number) => index % 4 === 3;
if (!crypto.randomUUID) {
  let next = 0;
  crypto.randomUUID = () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`;
}

function picture(index: number): string {
  const canvas = document.createElement('canvas');
  canvas.width = 480; canvas.height = [200, 360, 640][index % 3]!;
  const paint = canvas.getContext('2d')!;
  paint.fillStyle = ['#7aa7c7', '#c7a77a', '#8fbf9f'][index % 3]!;
  paint.fillRect(0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/png');
}
const pictures = [picture(0), picture(1), picture(2)];
const root = { id: 'root', sequence: 1, kind: 'message' as const, authorKind: 'user' as const, authorBotId: 'peer', authorName: '林安',
  content: '这次发布的问题都在这个话题里跟进。', mentions: { all: false, botIds: [] }, noticeCode: null, planId: null,
  attachments: [], createdAt: 1792990000000 };
const bodies = [
  () => '收到。',
  (i: number) => `第 ${i} 条：` + '这里把排查过程写完整，方便后来的人接着看。'.repeat(14),
  (i: number) => '```ts\n' + Array.from({ length: 22 }, (_, line) => `const step${line} = check(${i}, ${line});`).join('\n') + '\n```',
  () => '好的，我看一下。',
  (i: number) => Array.from({ length: 12 }, (_, line) => `- 核对项 ${i}-${line + 1}`).join('\n'),
];
const loaded = new Set<number>();
function reply(index: number) {
  const image = hasImage(index);
  return { ...root, id: `r${index}`, sequence: index + 1, threadRootId: root.id, content: bodies[index % bodies.length]!(index),
    authorBotId: index % 3 ? 'peer' : 'peer-2', authorName: index % 3 ? '林安' : '周宁', createdAt: root.createdAt + index * 60_000,
    attachments: image ? [attachment(index)] : [] };
}
function attachment(index: number) {
  return loaded.has(index)
    ? { id: `a${index}`, name: `shot-${index}.png`, category: 'image' as const, mimeType: 'image/png', size: 100, path: null, url: pictures[index % 3]! }
    : { id: `a${index}`, name: `shot-${index}.png`, category: 'image' as const, mimeType: 'image/png', size: 100, path: null, url: null, state: 'loading' as const };
}
let count = data.replies;
const wait = (ms: number) => new Promise(resolve => { setTimeout(resolve, ms); });
function emit(event: Record<string, unknown>) {
  (window as unknown as { __uiPage: { emit(name: string, value: unknown): void } }).__uiPage.emit('groupChanged', { groupId: 'fixture-group', ...event });
}
async function thread({ before }: { before?: number }) {
  await wait(data.readMs);
  const end = before ? Math.min(count, before - 2) : count;
  const start = Math.max(1, end - PAGE + 1);
  const indices = Array.from({ length: Math.max(0, end - start + 1) }, (_, i) => start + i);
  const replies = indices.map(reply);
  const late = indices.filter(index => hasImage(index) && !loaded.has(index));
  late.reverse().forEach((index, order) => setTimeout(() => {
    loaded.add(index);
    emit({ change: 'attachments', attachments: [attachment(index)] });
  }, data.lateMs + order * 40));
  return { ok: true, root: { ...root, replyCount: count }, replies, hasMore: start > 1, following: true, historyRevision: 'rev-1' };
}

async function cachedThread() {
  await wait(20);
  if (!data.cachedTo) return { ok: false, errorCode: 'NOT_FOUND' };
  const start = Math.max(1, data.cachedTo - PAGE + 1);
  const replies = Array.from({ length: data.cachedTo - start + 1 }, (_, i) => reply(start + i));
  return { ok: true, root: { ...root, replyCount: data.cachedTo }, replies, hasMore: start > 1, following: true, historyRevision: 'rev-1' };
}

function Scenario() {
  const [open, setOpen] = useState(false);
  const [focus, setFocus] = useState<{ messageId: string; nonce: number } | null>(null);
  Object.assign(window, { threadLocate: {
    open: (messageId: string | null) => { setFocus(messageId ? { messageId, nonce: performance.now() } : null); setOpen(true); },
    arrive: () => { count += 1; emit({ change: 'messages' }); },
  } });
  return <div className="flex h-screen" data-ui-page-subject>
    <div className="min-w-0 flex-1" />
    {open ? <ChatThreadPanel group={{ id: 'fixture-group', chatMode: 'standard', members: [], historyRevision: 'rev-1', serverBacked: true, messages: [root] } as unknown as BotGroupDetail}
      rootId="root" focus={focus} onClose={() => setOpen(false)} /> : null}
  </div>;
}

void mountPage({
  route: '/bots/groups/fixture-group',
  host: () => ({
    voiceInput: {
      getDataSnapshot: () => ({ settings: { ...getDefaultVoiceInputSettings('win32'), fastActivationEnabled: false }, history: [] }),
      onDataChanged: subscription('voiceDataChanged'), onEvent: subscription('voiceEvent'),
      onGlobalShortcutTrigger: subscription('voiceShortcut'), setGlobalShortcut: async () => ({ ok: true }),
      prewarm: async () => ({ ok: true }), start: forbid('voiceInput.start'),
    },
    onSelectionContextMenuAddToChat: subscription('selection-context-menu'),
    maker: { onBotGroupChanged: subscription('groupChanged'), chatServer: {
      reactors: async () => ({ ok: true, reactors: [] }), reactorsPage: async () => ({ ok: true, reactors: [] }),
      thread, cachedThread, followThread: async (input: { following: boolean }) => ({ ok: true, following: input.following }),
    } },
  }),
  render: () => <Scenario />,
});
