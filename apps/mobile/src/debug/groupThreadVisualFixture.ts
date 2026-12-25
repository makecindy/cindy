import type { ChatSendBody } from '../chat/chatServerClient';

const id = (n: number) => '14963000-0000-4000-8000-' + String(n).padStart(12, '0');
const members = ['林安', 'Aster', 'Nova', '王悦'].map((name, i) => ({
  id: id(i + 1), name, kind: i === 1 || i === 2 ? 'bot' : 'human', state: 'joined', role: 'member',
  ownerActorId: id(1), ownerName: '林安', avatar: null,
}));

function sample(mode: 'standard' | 'topic', start: number) {
  const now = Math.floor(Date.now() / 60000) * 60000 - 60000;
  const timestamp = (offset: number) => new Date(now + offset * 1000).toISOString();
  const room = { id: id(start), name: '产品体验组', kind: 'group', state: 'joined', revision: 1, archived: false,
    created_at: timestamp(0), updated_at: timestamp(4), response_mode: 'all', speaking_mode: 'auto', chat_mode: mode };
  const root = id(start + 1);
  const message = (n: number, author: typeof members[number], content: ChatSendBody['content'], mentions: string[]) => ({
    id: id(start + n), seq: String(n), authorId: author.id, author, origin: author.kind === 'human' ? 'user' : 'bot',
    content, mentions, createdAt: timestamp(n), deleted: false, threadRootId: n === 1 ? null : root, revision: 1,
    title: undefined as string | undefined,
  });
  const messages = ['这周的试用安排定了吗？', '桌面版今天可以试用。', '手机版也已准备好，周五开放试用。', '我来收集大家的反馈。']
    .map((text, i) => message(i + 1, members[[2, 1, 1, 3][i]!]!, [{ type: 'text', text }], []));
  return { room, messages, root, message };
}

const samples = [sample('standard', 100), sample('topic', 200)];

export function groupThreadVisualFixture(path: string, body: unknown) {
  if (path === '/v1/me') return { actor: members[0], capabilities: { groupTopicMode: 1, groupTopicRename: 1 } };
  if (path.startsWith('/v1/conversations?')) return samples.map(sample => sample.room);
  if (path.startsWith('/v1/changes?')) return { head: '4', cursor: '4', changes: [], hasMore: false };
  const sample = samples.find(({ room }) => path.startsWith('/v1/conversations/' + room.id + '/'));
  if (!sample) return [];
  const { room, messages, root, message } = sample;
  if (path.endsWith('/members')) return members;
  if (path.endsWith('/snapshot')) return { room, members, messages, cursor: String(messages.length), reads: [] };
  if (room.chat_mode === 'topic' && path.endsWith('/title')) {
    const row = messages.find(item => path.endsWith('/messages/' + item.id + '/title') && item.authorId === members[0]!.id && !item.threadRootId);
    const title = (body as { title?: string })?.title;
    if (!row || !title) throw new Error('Invalid topic rename');
    row.title = title;
    row.revision++;
    return row;
  }
  if (path.includes('/messages/')) return messages.find(item => path.endsWith('/' + item.id));
  if (path.includes('/messages?')) return messages.filter(item => item.threadRootId === (path.includes('threadRootId=') ? root : null)).reverse();
  if (path.endsWith('/messages') && body) {
    const sent = body as ChatSendBody;
    if (room.chat_mode === 'topic' && !sent.threadRootId && !sent.replyToId) {
      const row = { ...message(messages.length + 1, members[0]!, sent.content, sent.mentions), threadRootId: null, title: sent.title };
      messages.push(row);
      return row;
    }
    if (sent.threadRootId !== root || !messages.some(item => item.id === sent.replyToId)) throw new Error('REPLY_THREAD_MISMATCH');
    const row = { ...message(messages.length + 1, members[0]!, sent.content, sent.mentions), replyToId: sent.replyToId };
    messages.push(row);
    return row;
  }
  return [];
}
