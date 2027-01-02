import { describe, expect, it, vi } from 'vitest';
import { UI_ACTION_TRIGGER_PREFIX } from '../../../shared/interruptedTurn.js';
import { createCompanionMirror, mirrorMessageText, mirrorUploadTextPieces, splitMirrorText, type CompanionMirrorCursor, type CompanionMirrorRow } from '../mirror.js';
import { fakeApi, memoryState, rejection } from './fakes.js';

const ROOM = '10000000-0000-4000-8000-000000000001';
let nextId = 0;
const row = (role: string, content: unknown, extra: Partial<CompanionMirrorRow> = {}): CompanionMirrorRow => {
  nextId += 1;
  return { id: `m${String(nextId).padStart(5, '0')}`, clientId: `c${nextId}`, role, agentMeta: null, createdAt: 1_000 + nextId,
    content: typeof content === 'string' ? content : JSON.stringify(content), ...extra };
};
const user = (text: string, extra?: Partial<CompanionMirrorRow>) => row('user', { text, images: [], files: [] }, extra);
const reply = (text: string, extra?: Partial<CompanionMirrorRow>) => row('assistant', [{ type: 'text', text }], extra);

describe('mirrorMessageText', () => {
  it('keeps visible user text with attachment placeholders and assistant replies', () => {
    expect(mirrorMessageText(row('user', { text: 'look', images: [{ url: 'x', originalName: 'cat.png' }], files: [{ name: 'a.pdf', path: '/a.pdf' }] })))
      .toBe('look\n[附件: cat.png]\n[附件: a.pdf]');
    expect(mirrorMessageText(reply('hello'))).toBe('hello');
  });
  it('keeps an attachment-only message as placeholders', () => {
    expect(mirrorMessageText(row('user', { text: '', images: [{ url: 'x', originalName: 'cat.png' }], files: [] }))).toBe('[附件: cat.png]');
  });
  it.each([
    ['tool rows', row('tool_use', { name: 'Bash' })],
    ['thinking rows', row('thinking', 'hmm')],
    ['hidden synthetic input', row('user', `${UI_ACTION_TRIGGER_PREFIX}continue`)],
    ['messages that came from the room', user('hi', { clientId: 'chat-direct:exec-1' })],
    ['imported cloud history', reply('old', { clientId: 'cloud-history:abc' })],
    ['empty text', reply('   ')],
    ['automatic continuations', user('继续', { agentMeta: JSON.stringify({ autoResume: true }) })],
    ['coordination between teammates', user('hand off', { agentMeta: JSON.stringify({ botTaskCoordination: { kind: 'x' } }) })],
    ['a delegated continuation', user('continue', { agentMeta: JSON.stringify({ autoReviewUserText: { kind: 'delegated-continuation' } }) })],
    ['private coordination replies', reply('internal', { agentMeta: JSON.stringify({ botPrivateReply: true }) })],
    ['progress commentary', reply('checking files', { agentMeta: JSON.stringify({ assistantPhase: 'commentary' }) })],
    ['unconfirmed sampling output', reply('pending answer', { agentMeta: JSON.stringify({ samplingAttemptPending: true }) })],
    ['failed sampling output', reply('partial answer', { agentMeta: JSON.stringify({ failedSamplingAttempt: { threadId: 't', turnId: 'u', attempt: 1, itemId: 'i' } }) })],
    ['sub-agent output', reply('sub result', { agentMeta: JSON.stringify({ parentToolUseId: 'toolu_1' }) })],
    ['sub-agent output (snake case)', reply('sub result', { agentMeta: JSON.stringify({ parent_tool_use_id: 'toolu_1' }) })],
    ['Claude sub-agent output (parentUuid)', reply('sub result', { agentMeta: JSON.stringify({ parentUuid: 'toolu_subagent' }) })],
  ])('drops %s', (_name, value) => {
    expect(mirrorMessageText(value)).toBeNull();
  });
});

describe('owner-typed input', () => {
  it('keeps what the owner typed, which the host marks for the auto reviewer', () => {
    expect(mirrorMessageText(user('发送', { agentMeta: JSON.stringify({ autoReviewUserText: '发送',
      sourceDevice: { deviceId: 'phone', platform: 'mobile' } }) }))).toBe('发送');
  });

  it('keeps visible input from other sources, labelled as the chat labels it', () => {
    const labelled = (meta: unknown, text = 'hi') => mirrorMessageText(user(text, { agentMeta: JSON.stringify(meta) }));
    expect(labelled({ origin: { kind: 'session', senderSessionId: 's', senderSessionTitle: '整理' } })).toBe('〔来自任务「整理」〕\nhi');
    expect(labelled({ origin: { kind: 'session', senderSessionId: 's', senderSessionTitle: '整理' },
      autoReviewUserText: { kind: 'agent-request', request: { userText: null } } })).toBe('〔来自任务「整理」〕\nhi');
    expect(labelled({ origin: { kind: 'session', senderSessionId: 's', senderBotId: 'b', senderBotName: 'Mia' } })).toBe('〔来自伙伴「Mia」〕\nhi');
    expect(labelled({ origin: { kind: 'scheduler', scheduleId: 'r' } })).toBe('〔来自定时任务〕\nhi');
    expect(labelled({ sourcePlugin: { pluginId: 'p', name: 'Art' } })).toBe('〔来自插件「Art」〕\nhi');
    expect(labelled({ sharedTaskAuthor: { memberId: 'm', displayName: 'Ann' } })).toBe('〔来自共享任务成员「Ann」〕\nhi');
    expect(labelled({ sourceGroup: { groupId: 'g' } })).toBe('〔来自群聊〕\nhi');
    expect(labelled({ imSource: { im: 'feishu', userText: '取消订单' } }, '<group_chat_context>…</group_chat_context>\n取消订单')).toBe('〔来自飞书〕\n取消订单');
  });

  it('keeps what the owner typed on another device', () => {
    expect(mirrorMessageText(user('from my phone', { agentMeta: JSON.stringify({ sourceDevice: { deviceId: 'phone', platform: 'mobile' } }) })))
      .toBe('from my phone');
  });
});

describe('splitMirrorText', () => {
  it('splits long and multibyte text into room-sized parts', () => {
    const ascii = splitMirrorText('a'.repeat(65_000));
    expect(ascii.map(part => part.length)).toEqual([30_000, 30_000, 5_000]);
    const cjk = splitMirrorText('字'.repeat(30_000));
    expect(cjk.join('')).toBe('字'.repeat(30_000));
    expect(cjk.every(part => Buffer.byteLength(JSON.stringify(part)) <= 60_000)).toBe(true);
    const emoji = splitMirrorText('😀'.repeat(20_000));
    expect(emoji.join('')).toBe('😀'.repeat(20_000));
    expect(emoji.every(part => !/[\uD800-\uDBFF]$/.test(part))).toBe(true);
  });
});

describe('mirrorUploadTextPieces', () => {
  it('lists the exact room texts a mirrored row can produce', () => {
    const withFiles = row('user', { text: 'look', images: [{ url: 'x', originalName: 'cat.png' }], files: [{ name: 'a.pdf', path: '/a.pdf' }] });
    expect(mirrorUploadTextPieces(withFiles)).toEqual(['look\n[附件: cat.png]\n[附件: a.pdf]', 'look']);
    expect(mirrorUploadTextPieces(row('user', { text: '', images: [{ url: 'x', originalName: 'cat.png' }], files: [] })))
      .toEqual(['[附件: cat.png]', '']);
    expect(mirrorUploadTextPieces(reply('hello'))).toEqual(['hello']);
    expect(mirrorUploadTextPieces(row('tool_use', { name: 'Bash' }))).toEqual([]);
    expect(mirrorUploadTextPieces(user('old', { clientId: 'cloud-history:abc' }))).toEqual([]);
  });

  it('includes every split piece of a long message', () => {
    const long = `${'a'.repeat(30_000)}${'b'.repeat(30_000)}${'c'.repeat(5_000)}`;
    expect(mirrorUploadTextPieces(reply(long))).toEqual([...new Set(splitMirrorText(long))]);
  });
});

function setup(rows: CompanionMirrorRow[], failImport?: (call: number) => boolean, uploadMedia?: Parameters<typeof createCompanionMirror>[0]['uploadMedia'],
  replyAttachments?: Parameters<typeof createCompanionMirror>[0]['replyAttachments'],
  options: Pick<Parameters<typeof createCompanionMirror>[0], 'syncSince' | 'sessionClearedAt'> = {}) {
  let imports = 0;
  const { api, calls } = fakeApi((route, method) => {
    if (route === '/conversations' && method === 'POST') return { id: ROOM };
    if (route.endsWith('/import')) {
      imports += 1;
      if (failImport?.(imports)) throw rejection(503, 'UNAVAILABLE');
      return { messages: [] };
    }
    throw new Error(`unexpected ${route}`);
  });
  const { state } = memoryState();
  const after = (cursor: CompanionMirrorCursor) => (r: CompanionMirrorRow) =>
    r.createdAt > cursor.createdAt || (r.createdAt === cursor.createdAt && r.id > cursor.id);
  const mirror = createCompanionMirror({
    api, state, humanActorId: () => 'human',
    canonicalSession: async () => 'session-1',
    rowsAfter: async (_sessionId, cursor, limit) => rows.filter(after(cursor))
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)).slice(0, limit),
    latestRows: async (_sessionId, limit) => [...rows].reverse().slice(0, limit),
    ...(uploadMedia ? { uploadMedia } : {}),
    ...(replyAttachments ? { replyAttachments } : {}),
    ...options,
  });
  const imported = () => calls.filter(call => call.route.endsWith('/import'))
    .map(call => (call.data as { messages: Array<{ sourceId: string; authorId: string; content: Array<{ type?: string; text: string; mediaId?: string }> }> }).messages);
  return { mirror, state, calls, imported, rows };
}

describe('companion conversation mirror', () => {
  it('creates the deterministic room once and imports authored messages in order', async () => {
    const rows = [user('hi'), row('tool_use', {}), reply('hello')];
    const t = setup(rows);
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    expect(t.calls[0]).toMatchObject({ route: '/conversations', method: 'POST',
      data: { operationId: 'companion-room:actor', kind: 'direct', name: 'Mia', participants: ['actor'], sourceId: 'actor' } });
    expect(t.imported()).toEqual([[
      expect.objectContaining({ sourceId: `cindy:session-1:${rows[0]!.id}`, authorId: 'human', content: [{ type: 'text', text: 'hi' }],
        createdAt: new Date(rows[0]!.createdAt).toISOString() }),
      expect.objectContaining({ sourceId: `cindy:session-1:${rows[2]!.id}`, authorId: 'actor', content: [{ type: 'text', text: 'hello' }] }),
    ]]);
    expect(t.state.bot('bot')).toMatchObject({ roomId: ROOM, mirror: { sessionId: 'session-1', id: rows[2]!.id } });
    rows.push(user('again'));
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    expect(t.calls.filter(call => call.route === '/conversations')).toHaveLength(1);
    expect(t.imported()[1]!.map(m => m.content[0]!.text)).toEqual(['again']);
  });

  it('replaces NUL in mirrored text and source labels without changing the local rows or skipping later messages', async () => {
    const forwarded = user('a\0b\0c\\u0000', { agentMeta: JSON.stringify({
      origin: { kind: 'session', senderSessionId: 's', senderSessionTitle: 'A\0B' },
    }) });
    const rows = [forwarded, reply('\0'), user('next')];
    const original = structuredClone(rows);
    const t = setup(rows, call => call === 1);
    await expect(t.mirror.syncBot('bot', 'actor', 'Mia')).rejects.toThrow('UNAVAILABLE');
    expect(t.state.bot('bot')?.mirror?.id).toBe('');
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    const imports = t.calls.filter(call => call.route.endsWith('/import'));
    expect(imports).toHaveLength(2);
    expect(imports[1]!.data).toEqual(imports[0]!.data);
    expect(t.imported()[1]!.map(m => m.content[0]!.text)).toEqual(['〔来自任务「A\uFFFDB」〕\na\uFFFDb\uFFFDc\\u0000', '\uFFFD', 'next']);
    expect(t.state.bot('bot')?.mirror?.id).toBe(rows[2]!.id);
    expect(rows).toEqual(original);
  });

  it('replaces NUL in uploaded names and fallback placeholders without duplicating the uploaded file', async () => {
    const message = row('user', { text: 'see\0this', files: [
      { name: 'a\0.pdf', path: '/tmp/a.pdf' }, { name: 'b\0.pdf', path: '/tmp/b.pdf' },
    ] });
    const t = setup([message], undefined, async (_room, _source, [file]) => {
      if (file!.path === '/tmp/b.pdf') throw new Error('ATTACHMENT_UNAVAILABLE');
      return [{ type: 'media', mediaId: 'm-1', caption: file!.name }];
    });
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    expect(t.imported()[0]![0]!.content).toEqual([
      { type: 'text', text: 'see\uFFFDthis\n[附件: b\uFFFD.pdf]' },
      { type: 'media', mediaId: 'm-1', caption: 'a\uFFFD.pdf' },
    ]);
  });

  it('does not mirror failed sampling attempts as replies', async () => {
    const failed = reply('partial answer', { agentMeta: JSON.stringify({ failedSamplingAttempt: { threadId: 't', turnId: 'u', attempt: 1, itemId: 'i' } }) });
    const rows = [user('hi'), failed, reply('done')];
    const t = setup(rows);
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    expect(t.imported()[0]!.map(m => m.content[0]!.text)).toEqual(['hi', 'done']);
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    expect(t.imported().flat().map(m => m.content[0]!.text)).toEqual(['hi', 'done']);
  });

  it.each([false, true])('defers only pending sampling text with an existing cursor=%s', async (existing) => {
    const rows = [user('hi'), reply('previous reply')];
    const t = setup(rows);
    if (existing) await t.mirror.syncBot('bot', 'actor', 'Mia');
    const pending = reply('unconfirmed opening', { agentMeta: JSON.stringify({ samplingAttemptPending: { runtimeId: 'live' } }), samplingRuntimeId: 'live' });
    rows.push(pending, user('another input'), reply('normal reply from another engine'));
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    expect(t.imported().flat().map(message => message.content[0]!.text)).toEqual([
      'hi', 'previous reply', 'another input', 'normal reply from another engine',
    ]);
    expect(t.state.bot('bot')?.mirror?.id).toBe(rows[1]!.id);
    pending.agentMeta = JSON.stringify({ samplingAttemptPending: false,
      failedSamplingAttempt: { threadId: 't', turnId: 'u', attempt: 1, itemId: 'i' } });
    rows.push(reply('accepted retry', { createdAt: pending.createdAt + 11 * 60_000 }));
    await t.mirror.syncBot('bot', 'actor', 'Mia', { drain: true });
    expect(t.imported().flat().map(message => message.content[0]!.text)).toEqual([
      'hi', 'previous reply', 'another input', 'normal reply from another engine', 'accepted retry',
    ]);
    expect(t.state.bot('bot')?.mirror?.id).toBe(rows.at(-1)!.id);
  });

  it('revisits an accepted item after the trailing window and prevents an incomplete hand-over', async () => {
    const pending = reply('accepted later', { agentMeta: JSON.stringify({ samplingAttemptPending: true }) });
    const rows = [pending, user('still sending input', { createdAt: pending.createdAt + 11 * 60_000 })];
    const t = setup(rows);
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    expect(t.imported().flat().map(message => message.content[0]!.text)).toEqual(['still sending input']);
    await expect(t.mirror.syncBot('bot', 'actor', 'Mia', { drain: true })).rejects.toThrow('COMPANION_STILL_CHANGING');
    pending.agentMeta = JSON.stringify({ samplingAttemptPending: false });
    await t.mirror.syncBot('bot', 'actor', 'Mia', { drain: true });
    expect(t.imported().flat().map(message => message.content[0]!.text)).toEqual(['still sending input', 'accepted later']);
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    expect(t.imported().flat()).toHaveLength(2);
  });

  it('keeps the history backfill before a pending item that first fell outside the latest 200', async () => {
    const pending = reply('old pending answer', { agentMeta: JSON.stringify({ samplingAttemptPending: true }) });
    const rows = [pending, ...Array.from({ length: 260 }, (_, index) => user(`input-${index}`, { createdAt: pending.createdAt + 11 * 60_000 + index }))];
    const t = setup(rows);
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    expect(t.state.bot('bot')?.backfill).not.toMatchObject({ done: true });
    expect(t.imported().flat()).toHaveLength(260);
    pending.agentMeta = JSON.stringify({ samplingAttemptPending: false });
    await t.mirror.syncBot('bot', 'actor', 'Mia', { drain: true });
    expect(t.imported().flat()).toHaveLength(261);
    expect(t.imported().flat().filter(message => message.content[0]!.text === 'old pending answer')).toHaveLength(1);
    expect(t.state.bot('bot')?.backfill).toMatchObject({ done: true });
  });

  it.each([null, 'new-runtime'])('does not promote or block on an orphaned pending item after runtime retirement (%s)', async samplingRuntimeId => {
    const pending = reply('unconfirmed before shutdown', { agentMeta: JSON.stringify({
      samplingAttemptPending: samplingRuntimeId === null ? true : { runtimeId: 'old-runtime' },
    }), samplingRuntimeId });
    const rows = [pending, user('new input'), reply('new successful reply')];
    const t = setup(rows);
    await t.mirror.syncBot('bot', 'actor', 'Mia', { drain: true });
    expect(t.imported().flat().map(message => message.content[0]!.text)).toEqual(['new input', 'new successful reply']);
    expect(t.state.bot('bot')?.mirror?.id).toBe(rows[2]!.id);
    expect(pending.content).toContain('unconfirmed before shutdown');
  });

  it('backfills only the latest 200 eligible messages on the first run', async () => {
    const rows = Array.from({ length: 260 }, (_, i) => (i % 2 ? reply(`r${i}`) : user(`u${i}`)));
    const t = setup(rows);
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    const batches = t.imported();
    expect(batches.map(batch => batch.length)).toEqual([50, 50, 50, 50]);
    expect(batches.flat()[0]!.content[0]!.text).toBe('u60');
    expect(batches.flat().at(-1)!.content[0]!.text).toBe('r259');
  });

  it('sends the owner\'s files themselves when they upload, and only their names otherwise', async () => {
    const withFiles = user('look');
    withFiles.content = JSON.stringify({ text: 'look', images: [{ url: 'cindy-media://blobs/a.png', mimeType: 'image/png', originalName: 'cat.png', size: 3 }],
      files: [{ name: 'a.pdf', path: '/tmp/a.pdf' }] });
    const upload = vi.fn(async (_room: string, _source: string, files: Array<{ name: string }>) =>
      [{ type: 'media', mediaId: files[0]!.name === 'cat.png' ? 'm-1' : 'm-2', caption: files[0]!.name }]);
    const t = setup([withFiles], undefined, upload);
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    expect(upload).toHaveBeenCalledWith(ROOM, expect.stringContaining(withFiles.id),
      [expect.objectContaining({ category: 'image', url: 'cindy-media://blobs/a.png', name: 'cat.png' })], 'human');
    expect(upload).toHaveBeenCalledWith(ROOM, expect.stringContaining(withFiles.id),
      [expect.objectContaining({ category: 'file', path: '/tmp/a.pdf', name: 'a.pdf' })], 'human');
    expect(t.imported()[0]![0]!.content).toEqual([{ type: 'text', text: 'look' },
      { type: 'media', mediaId: 'm-1', caption: 'cat.png' }, { type: 'media', mediaId: 'm-2', caption: 'a.pdf' }]);

    const partial = setup([withFiles], undefined, vi.fn(async (_room: string, _source: string, files: Array<{ name: string }>) => {
      if (files[0]!.name === 'a.pdf') throw new Error('ATTACHMENT_UNAVAILABLE');
      return [{ type: 'media', mediaId: 'm-1', caption: 'cat.png' }];
    }));
    await partial.mirror.syncBot('bot', 'actor', 'Mia');
    expect(partial.imported()[0]![0]!.content).toEqual([{ type: 'text', text: 'look\n[附件: a.pdf]' }, { type: 'media', mediaId: 'm-1', caption: 'cat.png' }]);

    const failing = setup([withFiles], undefined, vi.fn(async () => { throw new Error('ATTACHMENT_UNAVAILABLE'); }));
    await failing.mirror.syncBot('bot', 'actor', 'Mia');
    expect(failing.imported()[0]![0]!.content).toEqual([{ type: 'text', text: 'look\n[附件: cat.png]\n[附件: a.pdf]' }]);
  });

  it('stops the pass while a file may still go up, and sends it with its message on the retry', async () => {
    const withFile = user('look');
    withFile.content = JSON.stringify({ text: 'look', files: [{ name: 'a.pdf', path: '/tmp/a.pdf' }] });
    let online = false;
    const upload = vi.fn(async () => {
      if (!online) throw Object.assign(new Error('MEDIA_UPLOAD_FAILED'), { status: 503 });
      return [{ type: 'media', mediaId: 'm-2', caption: 'a.pdf' }];
    });
    const t = setup([withFile], undefined, upload);
    await expect(t.mirror.syncBot('bot', 'actor', 'Mia')).rejects.toThrow('MEDIA_UPLOAD_FAILED');
    expect(t.imported()).toEqual([]);
    online = true;
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    expect(t.imported()[0]![0]!.content).toEqual([{ type: 'text', text: 'look' }, { type: 'media', mediaId: 'm-2', caption: 'a.pdf' }]);
  });

  describe('files a reply refers to', () => {
    const report = { id: '', name: 'report.docx', category: 'file' as const, mimeType: 'application/octet-stream', size: 10, url: null, path: '/work/documents/report.docx' };
    const upload = () => vi.fn(async (_room: string, _source: string, files: Array<{ name: string }>) =>
      [{ type: 'media', mediaId: 'm-r', caption: files[0]!.name }]);

    it('sends them with the reply: the text stays, the files ride as media blocks', async () => {
      const answer = reply('做好了 documents/report.docx');
      const find = vi.fn(async (_bot: string, _session: string, found: CompanionMirrorRow, text: string) => {
        expect(text).toBe('做好了 documents/report.docx');
        return [{ ...report, id: `${found.id}:reply:0` }];
      });
      const send = upload();
      const t = setup([user('做个报告'), answer], undefined, send, find);
      await t.mirror.syncBot('bot', 'actor', 'Mia');
      expect(find).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith(ROOM, expect.stringContaining(answer.id), [expect.objectContaining({ path: '/work/documents/report.docx' })], 'actor');
      expect(t.imported()[0]![1]!.content).toEqual([{ type: 'text', text: '做好了 documents/report.docx' }, { type: 'media', mediaId: 'm-r', caption: 'report.docx' }]);
    });

    it('does not look at replies that are not visible, or when files cannot be uploaded', async () => {
      const find = vi.fn(async () => [report]);
      const hidden = reply('internal documents/report.docx', { agentMeta: JSON.stringify({ botPrivateReply: true }) });
      const t = setup([user('hi'), hidden], undefined, upload(), find);
      await t.mirror.syncBot('bot', 'actor', 'Mia');
      expect(find).not.toHaveBeenCalled();
      const noUpload = setup([reply('documents/report.docx')], undefined, undefined, find);
      await noUpload.mirror.syncBot('bot', 'actor', 'Mia');
      expect(find).not.toHaveBeenCalled();
      expect(noUpload.imported()[0]![0]!.content).toEqual([{ type: 'text', text: 'documents/report.docx' }]);
    });

    it('reports unavailable explicit files without including a local path', async () => {
      const answer = reply('done');
      const gone = setup([answer], undefined, vi.fn(async () => { throw new Error('ATTACHMENT_UNAVAILABLE'); }),
        async () => [{ ...report, delivered: true }]);
      await gone.mirror.syncBot('bot', 'actor', 'Mia');
      expect(gone.imported()[0]![0]!.content).toEqual([{ type: 'text', text: 'done\n[附件未同步: report.docx]' }]);
    });

    it('keeps the reply text only for a file that never uploads, and retries one that may still go up', async () => {
      const answer = reply('see documents/report.docx');
      const find = async () => [{ ...report, id: `${answer.id}:reply:0` }];
      const gone = setup([answer], undefined, vi.fn(async () => { throw new Error('ATTACHMENT_UNAVAILABLE'); }), find);
      await gone.mirror.syncBot('bot', 'actor', 'Mia');
      expect(gone.imported()[0]![0]!.content).toEqual([{ type: 'text', text: 'see documents/report.docx' }]);
      const offline = setup([answer], undefined, vi.fn(async () => { throw Object.assign(new Error('MEDIA_UPLOAD_FAILED'), { status: 503 }); }), find);
      await expect(offline.mirror.syncBot('bot', 'actor', 'Mia')).rejects.toThrow('MEDIA_UPLOAD_FAILED');
      expect(offline.imported()).toEqual([]);
    });

    it('does not stop mirroring when the files cannot be listed', async () => {
      const t = setup([reply('hello')], undefined, upload(), vi.fn(async () => { throw new Error('EACCES'); }));
      await t.mirror.syncBot('bot', 'actor', 'Mia');
      expect(t.imported()[0]![0]!.content).toEqual([{ type: 'text', text: 'hello' }]);
    });
  });

  it('uploads the older history on later passes, oldest first, without re-sending', async () => {
    const rows = Array.from({ length: 260 }, (_, i) => (i % 2 ? reply(`r${i}`) : user(`u${i}`)));
    const t = setup(rows);
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    const first = t.imported().length;
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    const older = t.imported().slice(first).flat().map(message => message.content[0]!.text);
    expect(older).toEqual(Array.from({ length: 60 }, (_, i) => (i % 2 ? `r${i}` : `u${i}`)));
    expect(t.state.bot('bot')?.backfill?.done).toBe(true);
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    expect(t.imported().length).toBe(first + 2);
  });

  it('uploads the older history in the same pass when the first sync is a hand-over', async () => {
    const rows = Array.from({ length: 260 }, (_, i) => (i % 2 ? reply(`r${i}`) : user(`u${i}`)));
    const t = setup(rows);
    await t.mirror.syncBot('bot', 'actor', 'Mia', { drain: true });
    const texts = t.imported().flat().map(message => message.content[0]!.text);
    expect(new Set(texts).size).toBe(260);
    expect(t.state.bot('bot')?.backfill?.done).toBe(true);
  });

  it('uploads history from before the mirror started, also when the cursor came from a take-over', async () => {
    const old = [user('before'), reply('long ago')];
    const t = setup([...old]);
    t.state.update('bot', 'actor', entry => { entry.mirror = { sessionId: 'session-1', createdAt: old[1]!.createdAt, id: old[1]!.id }; });
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    expect(t.imported().flat().map(message => message.content[0]!.text)).toEqual(['before', 'long ago']);
  });

  it('advances the cursor only past successfully imported batches', async () => {
    const rows = Array.from({ length: 120 }, (_, i) => user(`u${i}`));
    const t = setup([], call => call === 2);
    t.state.update('bot', 'actor', entry => { entry.mirror = { sessionId: 'session-1', createdAt: 0, id: '' }; });
    t.rows.push(...rows);
    await expect(t.mirror.syncBot('bot', 'actor', 'Mia')).rejects.toThrow('UNAVAILABLE');
    expect(t.state.bot('bot')?.mirror?.id).toBe(rows[49]!.id);
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    const texts = t.imported().map(batch => batch.map(m => m.content[0]!.text));
    expect(texts[2]![0]).toBe('u50');
    expect(t.state.bot('bot')?.mirror?.id).toBe(rows[119]!.id);
  });

  it('caps an ordinary pass at ten pages, but drains the whole backlog before a hand-over', async () => {
    const t = setup([]);
    t.state.update('bot', 'actor', entry => { entry.mirror = { sessionId: 'session-1', createdAt: 0, id: '' }; });
    t.rows.push(...Array.from({ length: 2_300 }, (_, i) => user(`u${i}`)));
    const last = t.rows.at(-1)!.id;
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    expect(t.state.bot('bot')?.mirror?.id).not.toBe(last);
    await t.mirror.syncBot('bot', 'actor', 'Mia', { drain: true });
    expect(t.state.bot('bot')?.mirror?.id).toBe(last);
  });

  it('reports unsent rows only while a full pass would still upload or wait for something', async () => {
    const pendingMeta = JSON.stringify({ samplingAttemptPending: true });
    const t = setup([user('first'), reply('answer')]);
    const full = () => t.mirror.syncBot('bot', 'actor', 'Mia', { drain: true });
    const unsent = () => t.mirror.hasUnsent('bot', 'actor');
    expect(await unsent()).toBe(true);
    await full();
    expect(await unsent()).toBe(false);

    const cursor = t.state.bot('bot')!.mirror!;
    const late = reply('late', { agentMeta: pendingMeta, createdAt: cursor.createdAt - 1 });
    t.rows.splice(1, 0, late);
    expect(await unsent()).toBe(false);
    late.agentMeta = null;
    expect(await unsent()).toBe(true);
    await full();
    expect(await unsent()).toBe(false);

    t.rows.push(row('tool_use', { name: 'Bash' }), reply('old', { clientId: 'cloud-history:abc' }));
    expect(await unsent()).toBe(false);
    const running = reply('still writing', { agentMeta: pendingMeta });
    t.rows.push(running);
    expect(await unsent()).toBe(true);
    await expect(full()).rejects.toThrow('COMPANION_STILL_CHANGING');
    running.agentMeta = null;
    await full();
    expect(await unsent()).toBe(false);
  });

  it('settles within one more pass when new rows barely overflow the recent list, and still reports a late row', async () => {
    const rows = [user('first')];
    const t = setup(rows);
    await t.mirror.syncBot('bot', 'actor', 'Mia', { drain: true });
    rows.push(...Array.from({ length: 401 }, (_, i) => user(`u${i}`)));
    await t.mirror.syncBot('bot', 'actor', 'Mia', { drain: true });
    await t.mirror.syncBot('bot', 'actor', 'Mia', { drain: true });
    expect(await t.mirror.hasUnsent('bot', 'actor')).toBe(false);
    rows.splice(2, 0, user('late', { createdAt: rows[1]!.createdAt }));
    expect(await t.mirror.hasUnsent('bot', 'actor')).toBe(true);
  });

  it('settles after one more pass when a large first upload has pushed the newest rows out of the recent list', async () => {
    const t = setup(Array.from({ length: 1_500 }, (_, i) => user(`u${i}`)));
    await t.mirror.syncBot('bot', 'actor', 'Mia', { drain: true });
    await t.mirror.syncBot('bot', 'actor', 'Mia', { drain: true });
    expect(await t.mirror.hasUnsent('bot', 'actor')).toBe(false);
  });

  it('does not write state when the lookback window holds only unuploadable rows', async () => {
    const rows = [user('first'), reply('answer')];
    let since: number | undefined;
    const t = setup(rows, undefined, undefined, undefined, { syncSince: () => since });
    await t.mirror.syncBot('bot', 'actor', 'Mia', { drain: true });
    const updates = vi.spyOn(t.state, 'update');
    const cursor = t.state.bot('bot')!.mirror!;
    since = cursor.createdAt;
    rows.push(
      reply('restored copy', { id: 'row-restored', clientId: 'restored:old-session:row-restored:cloud-history:c1', createdAt: cursor.createdAt - 2 }),
      user('while sync was off', { createdAt: cursor.createdAt - 1 }),
    );
    await t.mirror.syncBot('bot', 'actor', 'Mia', { drain: true });
    await t.mirror.syncBot('bot', 'actor', 'Mia', { drain: true });
    await t.mirror.syncBot('bot', 'actor', 'Mia', { drain: true });
    expect(t.imported()).toHaveLength(1);
    expect(updates).not.toHaveBeenCalled();
    expect(t.state.bot('bot')?.mirror).toEqual(cursor);
  });

  it('uploads an uploadable lookback row once while unuploadable rows share the window', async () => {
    const rows = [user('first'), reply('answer')];
    let since: number | undefined;
    const t = setup(rows, undefined, undefined, undefined, { syncSince: () => since });
    await t.mirror.syncBot('bot', 'actor', 'Mia', { drain: true });
    const updates = vi.spyOn(t.state, 'update');
    const cursor = t.state.bot('bot')!.mirror!;
    since = cursor.createdAt - 5;
    const late = user('late but uploadable', { createdAt: cursor.createdAt - 3 });
    rows.push(
      reply('restored copy', { id: 'row-restored', clientId: 'restored:old-session:row-restored:cloud-history:c1', createdAt: cursor.createdAt - 7 }),
      user('while sync was off', { createdAt: cursor.createdAt - 6 }),
      late,
    );
    await t.mirror.syncBot('bot', 'actor', 'Mia', { drain: true });
    expect(t.imported()[1]?.map(message => message.content[0]!.text)).toEqual(['late but uploadable']);
    expect(updates).toHaveBeenCalledTimes(1);
    await t.mirror.syncBot('bot', 'actor', 'Mia', { drain: true });
    await t.mirror.syncBot('bot', 'actor', 'Mia', { drain: true });
    expect(updates).toHaveBeenCalledTimes(1);
  });

  it('does not write state when a lookback pass leaves the recent order unchanged', async () => {
    const rows = [user('first'), reply('answer')];
    let fail = false;
    const t = setup(rows, call => fail && call === 2);
    await t.mirror.syncBot('bot', 'actor', 'Mia', { drain: true });
    const updates = vi.spyOn(t.state, 'update');
    const cursor = t.state.bot('bot')!.mirror!;
    rows.push(user('late but unreachable', { createdAt: cursor.createdAt - 1 }));
    fail = true;
    await expect(t.mirror.syncBot('bot', 'actor', 'Mia', { drain: true })).rejects.toThrow('UNAVAILABLE');
    expect(updates).not.toHaveBeenCalled();
  });

  it('splits a long reply into parts with stable source ids', async () => {
    const long = reply('y'.repeat(31_000));
    const t = setup([long]);
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    expect(t.imported()[0]!.map(m => m.sourceId)).toEqual([`cindy:session-1:${long.id}`, `cindy:session-1:${long.id}:p1`]);
  });

  it('reaches a new message behind more restored cloud history than one pass reads', async () => {
    const t = setup([user('mine')]);
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    t.rows.push(...Array.from({ length: 2_500 }, (_, i) => user(`history ${i}`, { clientId: `cloud-history:${i}` })), user('new local'));
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    expect(t.imported().flat().map(message => message.content[0]!.text)).toEqual(['mine', 'new local']);
  });

  it('does nothing without a canonical Session', async () => {
    const { api, calls } = fakeApi(() => ({}));
    const mirror = createCompanionMirror({ api, state: memoryState().state, humanActorId: () => 'human',
      canonicalSession: async () => null, rowsAfter: async () => [], latestRows: async () => [] });
    await mirror.syncBot('bot', 'actor', 'Mia');
    expect(calls).toEqual([]);
  });
});

describe('restored cloud history copies', () => {
  const ID = 'row-1';
  const withFile = (clientId: string, id = ID) => row('user', { text: 'same text', images: [], files: [{ name: 'a.txt', path: '/synthetic/a.txt' }] },
    { id, clientId, createdAt: 5_000 });

  it('skips only the exact copy, still uploading an ordinary message with the same text and time', async () => {
    const upload = vi.fn(async () => [{ type: 'media', mediaId: 'm1' }]);
    const t = setup([withFile(`restored:old-session:${ID}:cloud-history:c1`), withFile('typed', 'row-2')], undefined, upload);
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    expect(t.imported().flat().map(message => message.sourceId)).toEqual(['cindy:session-1:row-2']);
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['another row id', 'restored:old-session:row-2:cloud-history:c1'],
    ['a longer row id', `restored:old-session:x${ID}:cloud-history:c1`],
    ['no restored prefix', `old-session:${ID}:cloud-history:c1`],
    ['text before the prefix', `x:restored:old-session:${ID}:cloud-history:c1`],
    ['no session id', `restored::${ID}:cloud-history:c1`],
    ['an extra segment', `restored:old:session:${ID}:cloud-history:c1`],
    ['no row id', 'restored:old-session:cloud-history:c1'],
    ['no cloud prefix', `restored:old-session:${ID}:c1`],
    ['an ordinary original id', `restored:old-session:${ID}:typed`],
    ['a direct original id', `restored:old-session:${ID}:chat-direct:e:c1`],
    ['a lookalike cloud prefix', `restored:old-session:${ID}:cloud-history-c1`],
    ['no cloud id', `restored:old-session:${ID}:cloud-history:`],
    ['a compound cloud id', `restored:old-session:${ID}:cloud-history:c1:x`],
  ])('uploads a message whose client id has %s', async (_name, clientId) => {
    const t = setup([withFile(clientId)]);
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    expect(t.imported().flat().map(message => message.sourceId)).toEqual([`cindy:session-1:${ID}`]);
  });
});

describe('cursor safety', () => {
  it('re-scans a trailing window for rows persisted late, without re-sending recent imports', async () => {
    const rows = [user('one'), reply('two')];
    const t = setup(rows);
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    expect(t.imported()).toHaveLength(1);
    const late = reply('late reply', { createdAt: rows[1]!.createdAt - 1 });
    t.rows.push(late);
    t.rows.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    expect(t.imported()[1]!.map(m => m.content[0]!.text)).toEqual(['late reply']);
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    expect(t.imported()).toHaveLength(2);
  });

  it('never lets imported history move the cursor forward', async () => {
    const own = user('mine');
    const t = setup([own]);
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    t.rows.push(reply('from peer', { clientId: 'cloud-history:x', createdAt: own.createdAt + 86_400_000 }));
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    expect(t.state.bot('bot')?.mirror?.id).toBe(own.id);
    const next = user('typed after');
    t.rows.push(next);
    await t.mirror.syncBot('bot', 'actor', 'Mia');
    expect(t.imported().at(-1)!.map(m => m.content[0]!.text)).toEqual(['typed after']);
  });

  it('skips rows at or before sessionClearedAt during backfill and incremental mirror', async () => {
    const before = user('before clear', { createdAt: 10_000 });
    const atBoundary = reply('at clear', { createdAt: 20_000 });
    const after = user('after clear', { createdAt: 30_000 });
    const rows = [before, atBoundary, after];
    let clearedAt: number | null = 20_000;
    const { api, calls } = fakeApi((route, method) => {
      if (route === '/conversations' && method === 'POST') return { id: ROOM };
      if (route.endsWith('/import')) return { messages: [] };
      throw new Error(`unexpected ${route}`);
    });
    const { state } = memoryState();
    const mirror = createCompanionMirror({
      api,
      state,
      humanActorId: () => 'human',
      canonicalSession: async () => 'session-1',
      sessionClearedAt: async () => clearedAt,
      rowsAfter: async (_sessionId, cursor, limit) => rows
        .filter(r => r.createdAt > cursor.createdAt || (r.createdAt === cursor.createdAt && r.id > cursor.id))
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
        .slice(0, limit),
      latestRows: async (_sessionId, limit) => [...rows].reverse().slice(0, limit),
    });
    const importedTexts = () => calls
      .filter(call => call.route.endsWith('/import'))
      .flatMap(call => (call.data as { messages: Array<{ content: Array<{ text: string }> }> }).messages)
      .map(message => message.content[0]!.text);

    await mirror.syncBot('bot', 'actor', 'Mia');
    expect(importedTexts()).toEqual(['after clear']);

    clearedAt = 40_000;
    rows.push(
      reply('pre-second-clear', { createdAt: 35_000 }),
      user('post-second-clear', { createdAt: 45_000 }),
    );
    await mirror.syncBot('bot', 'actor', 'Mia');
    expect(importedTexts()).toEqual(['after clear', 'post-second-clear']);
  });
});
