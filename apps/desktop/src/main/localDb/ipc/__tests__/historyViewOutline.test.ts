import { DatabaseSync } from 'node:sqlite';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';
import { historyOutlineContent, historyOutlineContentStamp, withHistoryArtifacts } from '../historyViewOutline';
import { historyViewLeaves, projectHistoryView, historyWorkSummaries, type HistoryMessageSource } from '@cindy/maker-shared/message-window';
import { dispatchNeedsAttention } from '@cindy/maker-shared/task-dispatch-outcome';
import { withToolProcessMedia } from '@cindy/maker-shared/tool-process-media';

function outline(role: string, content: unknown, agentMeta: unknown = null, raw = false) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE messages (role TEXT, content TEXT, agent_meta TEXT)');
    db.prepare('INSERT INTO messages VALUES (?, ?, ?)').run(role, raw ? String(content) : JSON.stringify(content), JSON.stringify(agentMeta));
    const query = new SQLiteSyncDialect().sqlToQuery(historyOutlineContent());
    const row = db.prepare(`SELECT ${query.sql} AS content FROM messages`).get(...query.params as string[])!;
    try { return JSON.parse(row.content as string); } catch { return row.content; }
  } finally { db.close(); }
}

function stamp(content: string | null) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE messages (content TEXT)');
    db.prepare('INSERT INTO messages VALUES (?)').run(content);
    const query = new SQLiteSyncDialect().sqlToQuery(historyOutlineContentStamp());
    return db.prepare(`SELECT ${query.sql} AS stamp FROM messages`).get(...query.params as string[])!.stamp as string | null;
  } finally { db.close(); }
}

function legacyStamp(content: string | null): string | null {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE messages (content TEXT)');
    db.prepare('INSERT INTO messages VALUES (?)').run(content);
    return db.prepare("SELECT length(content) || ':' || substr(content, -24) AS stamp FROM messages").get()!.stamp as string | null;
  } finally { db.close(); }
}

describe('SQLite history outline', () => {
  it.each([
    ['mcp__cindy_helper__call_tool', { name: 'send_to_session', args: { message: 'secret' } }],
    ['cindy_mcp_call_tool', { server: 'cindy_helper', tool: 'call_tool', args: { name: 'send_to_session', args: { message: 'secret' } } }],
  ])('keeps a refused dispatch through %s readable without its message', (toolName, input) => {
    const call = outline('tool_use', { toolName, toolUseId: 'send', input });
    expect(JSON.stringify(call)).not.toContain('secret');
    const source = (id: number, role: string, content: unknown): HistoryMessageSource => ({ id: `${id}`, clientId: `${id}`, role, content,
      createdAt: new Date(id * 1000).toISOString(), ...(role === 'tool_result' ? { toolUseId: 'send' } : {}) });
    const shown = (result: unknown) => projectHistoryView([source(0, 'user', 'Pass it on'), source(1, 'thinking', 'plan'), source(2, 'tool_use', call),
      source(3, 'tool_result', outline('tool_result', JSON.stringify(result))), { ...source(4, 'assistant', 'Done'), agentMeta: { turnCompleted: true } }], false, true)
      .flatMap(item => item.type === 'messages' ? item.messages.map(message => message.id) : []);
    expect(shown({ ok: false, errorCode: 'NOT_FOUND' })).toEqual(expect.arrayContaining(['2', '3']));
    expect(shown('timed out')).toEqual(expect.arrayContaining(['2', '3']));
    expect(shown({ ok: true, target_session_id: 'task', wake_kind: 'created' })).toEqual(expect.arrayContaining(['2', '3']));
    const ordinary = projectHistoryView([source(0, 'user', 'Pass it on'), source(1, 'thinking', 'plan'),
      source(2, 'tool_use', outline('tool_use', { toolName: 'mcp__cindy_helper__call_tool', toolUseId: 'send', input: { name: 'memory_read' } })),
      source(3, 'tool_result', outline('tool_result', 'timed out')), { ...source(4, 'assistant', 'Done'), agentMeta: { turnCompleted: true } }], false, true)
      .flatMap(item => item.type === 'messages' ? item.messages.map(message => message.id) : []);
    expect(ordinary).not.toContain('3');
  });
  it.each([
    ['an interrupted worker', { ok: true, worker_id: 'w', stop_outcome: 'stopped' }, true],
    ['a batch that was created', { ok: true, results: [{ status: 'created' }, { status: 'created' }] }, true],
    ['a batch with a failed part', { ok: true, results: [{ status: 'created' }, { status: 'failed' }] }, false],
    ['a batch with a refused part', { ok: true, results: [{ ok: false }] }, false],
    ['a send that still needs access', { ok: true, worker_id: 'w', reply_access_prompt: true }, false],
    ['a refusal', { ok: false, worker_id: 'w' }, false],
    ['plain result values', { ok: true, results: ['one', 2, null] }, true],
    ['results that are not a list', { ok: true, results: { x: { status: 'failed' } } }, true],
    ['a number in place of a yes', { ok: 1, worker_id: 'w' }, false],
  ])('says whether %s was delivered, without its details', (_name, result, delivered) => {
    const text = JSON.stringify(result);
    for (const content of [outline('tool_result', text, null, true), outline('tool_result', text), outline('tool_result', [{ type: 'text', text }])]) {
      expect(dispatchNeedsAttention(content)).toBe(!delivered);
      expect(String(content).length).toBeLessThan(20);
    }
  });
  it('never shortens the receipt of a started task to a bare success', () => {
    for (const details of [{}, { worker_id: 'w' }, { results: [] }, { note: 'x'.repeat(17_000) }]) {
      const receipt = { ok: true, target_session_id: 'task', wake_kind: 'created', ...details };
      const text = JSON.stringify(receipt);
      for (const content of [outline('tool_result', text, null, true), outline('tool_result', text), outline('tool_result', [{ type: 'text', text }])]) {
        expect(['', JSON.stringify(receipt)]).toContain(content === '' ? '' : JSON.stringify(content));
      }
    }
    expect(outline('tool_result', JSON.stringify({ ok: true, worker_id: 'w', note: 'x'.repeat(17_000) }))).toBe('');
  });
  it.each(['mcp:cindy:ghost_call', 'mcp__cindy_ghosts__ghost_call', 'cindy_mcp_call_tool'])(
    'keeps only the plugin target of %s, preserving missing versus null namespace', (toolName) => {
      for (const namespace of [undefined, null, 'acme']) {
        const target = { ghost_id: 'helper', ...(namespace === undefined ? {} : { namespace }) };
        const args = { ...target, tool: 'ping', args: { private: 'secret'.repeat(20000) } };
        const input = toolName === 'cindy_mcp_call_tool' ? { server: 'cindy', tool: 'ghost_call', args } : args;
        const result = outline('tool_use', { toolName, toolUseId: 'call-1', input });
        expect(toolName === 'cindy_mcp_call_tool' ? result.input.args : result.input).toEqual(target);
        expect(JSON.stringify(result)).not.toContain('secret');
        expect(JSON.stringify(result).length).toBeLessThan(250);
        const outlined = withHistoryArtifacts({ id: 'call', clientId: 'call', role: 'tool_use',
          content: result, createdAt: '', agentMeta: { replyToClientId: 'origin', sdkSessionId: 'sdk' } });
        expect(outlined.agentMeta).toEqual({ replyToClientId: 'origin' });
      }
    },
  );
  it('excludes repeated SDK bookkeeping from outlined rows while retaining grouping metadata', () => {
    const agentMeta = { parentUuid: 'agent', model: 'model', delivery: 'steer',
      turnCompleted: true, turnUsageDetails: { totalTokens: 12 }, unknown: 'keep',
      uuid: 'sdk-row', sdkSessionId: 'sdk-session', requestId: 'request',
      replyToClientId: 'reply', usage: { details: 'x'.repeat(20000) } };
    const source = { id: '1', clientId: '1', role: 'thinking', content: '', createdAt: '', agentMeta };
    const projected = withHistoryArtifacts(source);
    expect(projected.agentMeta).toEqual({ parentUuid: 'agent', model: 'model', delivery: 'steer',
      turnCompleted: true, turnUsageDetails: { totalTokens: 12 }, unknown: 'keep' });
    expect(source.agentMeta).toBe(agentMeta);
    expect(source.agentMeta.usage.details).toHaveLength(20000);
  });
  it('stamps a body with a short fact that changes when it is rewritten in place', () => {
    const summary = JSON.stringify('build summary');
    const full = JSON.stringify(`build summary\n${'full log line\n'.repeat(50000)}`);
    expect(stamp(summary)).not.toBe(stamp(full));
    expect(stamp(full)?.length).toBeLessThan(256);
    expect(stamp(JSON.stringify('结果：完成'))).toBe(stamp(JSON.stringify('结果：完成')));
  });
  it('does not weaken the character-based invalidation contract across UTF-8 and text boundaries', () => {
    const tail = 'q'.repeat(120);
    const pairs = [
      [`ab${tail}`, `é${tail}`],
      [`${tail}中文`, `${tail}中义`],
      [`${'😀'.repeat(23)}a`, `${'😀'.repeat(24)}`],
      [`${'😀'.repeat(24)}`, `${'😀'.repeat(23)}😁`],
      [`${'e\u0301'.repeat(30)}${tail}`, `${'e\u0301'.repeat(29)}e${tail}`],
      [JSON.stringify({ result: '完成😀', detail: `${tail}a` }), JSON.stringify({ result: '完成😀', detail: `${tail}b` })],
      [`plain text ${tail}a`, `plain text ${tail}b`],
    ];
    for (const [before, after] of pairs) {
      expect(legacyStamp(before)).not.toBe(legacyStamp(after));
      expect(stamp(before)).not.toBe(stamp(after));
    }
    for (const content of [null, '', `prefix\u0000${'😀'.repeat(30)}`]) {
      expect(stamp(content)).toBe(legacyStamp(content));
    }
  });
  it('does not return folded thinking, tool outputs or file bodies to the main thread', () => {
    const body = 'private heavy body '.repeat(100000);
    expect(JSON.stringify(outline('thinking', { text: body, durationMs: 1000 })).length).toBeLessThan(100);
    expect(outline('thinking', { text: '', durationMs: 0 })).toEqual({ isRedacted: false, durationMs: 0 });
    expect(outline('tool_result', body)).toBe('');
    const content = outline('tool_use', { toolName: 'Write', input: { file_path: '/work/report.md', content: body } });
    expect(JSON.stringify(content)).not.toContain(body);
    const result = withHistoryArtifacts({ id: '1', clientId: '1', role: 'tool_use', content, createdAt: '2026-09-25T00:00:00Z' });
    expect(result.historyArtifacts).toMatchObject([{ path: '/work/report.md', source: 'tool' }]);
  });
  it('keeps generated pictures at web and xdt image addresses outside reopened folded work', () => {
    const at = (id: number) => new Date(1_700_000_000_000 + id * 1000).toISOString();
    const step = (id: number, toolName: string, url: string): HistoryMessageSource[] => [
      { id: String(id), clientId: `c${id}`, role: 'tool_use', createdAt: at(id),
        content: outline('tool_use', { toolName, toolUseId: `t${id}`, acpKind: 'other', input: {} }) },
      { id: String(id + 1), clientId: `c${id + 1}`, role: 'tool_result', createdAt: at(id + 1), toolUseId: `t${id}`,
        content: outline('tool_result', withToolProcessMedia('Done', [{ kind: 'image', url }])) },
      { id: String(id + 2), clientId: `c${id + 2}`, role: 'assistant', createdAt: at(id + 2), content: `after ${toolName}` },
    ];
    const rows = [
      { id: '0', clientId: 'c0', role: 'user', createdAt: at(0), content: 'Draw a poster' },
      ...step(1, 'Read', 'https://images.example/screen.png'),
      ...step(4, 'generate_image', 'https://images.example/poster.png'),
      ...step(7, 'generate_image', 'xdt-image://fixture/poster.png'),
      { id: '10', clientId: 'c10', role: 'assistant', createdAt: at(10), content: 'Done', agentMeta: { turnCompleted: true } },
    ].map(withHistoryArtifacts);
    const shown = historyViewLeaves(projectHistoryView(rows, false, true))
      .flatMap((item) => item.type === 'messages' ? item.messages.map((message) => message.id) : []);
    expect(shown).toEqual(expect.arrayContaining(['5', '8']));
    expect(shown).not.toContain('2');
  });

  it('lists the images a command wrote on the reopened folded work', () => {
    const row = (id: number, role: string, content: unknown): HistoryMessageSource => ({
      id: String(id), clientId: `c${id}`, role, content, createdAt: new Date(1_700_000_000_000 + id * 1000).toISOString(),
    });
    const images = [{ kind: 'image' as const, url: `cindy-media://blobs/${'a'.repeat(64)}.png`, source: 'command' as const }];
    const rows = [row(0, 'user', 'Draw'),
      row(1, 'tool_use', outline('tool_use', { toolName: 'Bash', toolUseId: 't', input: { command: 'python draw.py' } })),
      { ...row(2, 'tool_result', outline('tool_result', withToolProcessMedia('ok', images))), toolUseId: 't' },
      { ...row(3, 'assistant', 'Done'), agentMeta: { turnCompleted: true } }].map(withHistoryArtifacts);
    expect(historyWorkSummaries(projectHistoryView(rows, false, true)).map((summary) => summary.images)).toEqual([images]);
  });

  it('folds plain-text tool output while keeping artifact candidates and failures', () => {
    const body = 'Checking original UI image catalogs: 55\n'.repeat(50000);
    expect(outline('tool_result', body, null, true)).toBe('');
    expect(outline('tool_result', `<tool_use_error>${body}`, null, true)).toBe('<tool_use_error>');
    expect(outline('tool_result', 'saved cindy-media://blobs/a.png', null, true)).toBe('saved cindy-media://blobs/a.png');
    expect(outline('tool_result', 'xdt-file:///work/report.pdf', null, true)).toBe('xdt-file:///work/report.pdf');
    expect(outline('tool_result', `const xdt_helper = 1;\n${body}`, null, true)).toBe('');
    expect(outline('tool_result', `${body}see xdt-file:///work/report.pdf`, null, true)).toBe('');
  });
  it('keeps visible prose, artifacts and malformed legacy bodies intact', () => {
    expect(outline('assistant', 'Final answer')).toBe('Final answer');
    expect(outline('assistant', 'Internal prose', { parentUuid: 'agent' })).toBe('');
    const media = JSON.stringify({ xdt_image_url: 'cindy-media://blobs/test.png' });
    expect(outline('tool_result', media)).toBe(media);
    expect(outline('tool_result', 'xdt-file://report.pdf')).toBe('xdt-file://report.pdf');
    expect(outline('tool_use', '{broken', null, true)).toBe('{broken');
    expect(() => outline('tool_use', { toolName: 'file_change', input: { changes: ['malformed'] } })).not.toThrow();
  });
  it('finds exact artifact markers after multibyte text and applies receipt limits in characters', () => {
    const prefix = '结果😀'.repeat(3000);
    expect(outline('tool_result', `${prefix} xdt cindy xdtfile cindy_process`)).toBe('');
    for (const marker of ['xdt_card_id', 'xdt-file:///work/file', 'cindy-media://blobs/file']) {
      const output = `${prefix}\0${marker}`;
      expect(outline('tool_result', output)).toBe(output);
    }
    const receipt = 'cindy_process_media'.padStart(16382, '中');
    expect(outline('tool_result', receipt)).toBe(receipt);
    expect(outline('tool_result', receipt + '中')).toBe('');
    expect(outline('tool_result', `${prefix}<tool_use_error>`)).toBe('<tool_use_error>');
  });
  it('retains command file candidates without sending command bodies in the summary', () => {
    const content = outline('tool_use', { toolName: 'Bash', input: { command: 'echo done > /work/report.txt' } });
    const result = withHistoryArtifacts({ id: '1', clientId: '1', role: 'tool_use', content, createdAt: '2026-09-25T00:00:00Z' });
    expect(result.historyArtifacts).toMatchObject([{ path: '/work/report.txt', source: 'command' }]);
    expect(JSON.stringify(result.historyArtifacts)).not.toContain('echo');
  });
  it.each(['Bash', 'exec'])('bounds long %s command outlines after extracting trailing output paths', (toolName) => {
    const command = `echo '${'x'.repeat(300000)}' > /work/trailing-report.txt`;
    const content = outline('tool_use', { toolName, input: { command, displayCommand: command } });
    const result = withHistoryArtifacts({ id: '1', clientId: '1', role: 'tool_use', content, createdAt: '2026-09-25T00:00:00Z' });
    expect(JSON.stringify(result).length).toBeLessThan(1500);
    expect(result.historyArtifacts).toMatchObject([{ path: '/work/trailing-report.txt', source: 'command' }]);
    expect(content.input.command).toBe(command);
    const empty = outline('tool_use', { toolName, input: null });
    expect(() => withHistoryArtifacts({ id: '2', clientId: '2', role: 'tool_use', content: empty, createdAt: '' })).not.toThrow();
  });
  it('distinguishes plain output from escaped, indented and embedded failures', () => {
    const body = '工具结果：完成\n'.repeat(4096);
    expect(outline('tool_result', body)).toBe('');
    expect(outline('tool_result', body, { toolResultIsError: true })).toBe('<tool_use_error>');
    expect(outline('tool_result', body, { toolResultIsError: false })).toBe('');
    expect(outline('tool_result', body + '17:10:00 finished')).toBe('');
    expect(outline('tool_result', body + 'xdt-file:///work/final.pdf')).toBe(body + 'xdt-file:///work/final.pdf');
    expect(outline('tool_result', body + 'cindy-media://blobs/file.png')).toBe(body + 'cindy-media://blobs/file.png');
    const malformed = '"saved xdt-file:///work/report.pdf';
    expect(outline('tool_result', malformed, null, true)).toBe(malformed);
    expect(outline('tool_result', malformed + body, null, true)).toBe('');
    expect(outline('tool_result', '"saved xdt-file:broken', null, true)).toBe('');
    for (const prefix of ['', ' ', '\r\n', '\t']) {
      expect(outline('tool_result', prefix + '{"ok":false}')).toBe('<tool_use_error>');
    }
    expect(outline('tool_result', '"\\u007b\\"ok\\"\\u003afalse}"', null, true)).toBe('<tool_use_error>');
    expect(outline('tool_result', { status: 'error' })).toBe('<tool_use_error>');
    expect(outline('tool_result', body + '<tool_use_error>')).toBe('<tool_use_error>');
  });
  it('retains structured failures and rejects malformed file changes', () => {
    for (const result of [{ ok: false }, { success: false }, { status: 'FAILED' }]) {
      expect(outline('tool_result', JSON.stringify(result))).toBe('<tool_use_error>');
    }
    expect(outline('tool_result', JSON.stringify({ ok: true }))).toBe('');
    const content = outline('tool_use', { toolName: 'file_change', input: { changes: [{ path: '/work/no.md', kind: { type: 'add' } }] } });
    expect(withHistoryArtifacts({ id: '1', clientId: '1', role: 'tool_use', content, createdAt: '2026-09-25T00:00:00Z' }).historyArtifacts).toBeUndefined();
  });
  it('keeps a send_to_session receipt readable', () => {
    const receipt = JSON.stringify({ ok: true, target_session_id: 's-1', wake_kind: 'created', target_title: 'Fix it' });
    expect(outline('tool_result', receipt, null, true)).toEqual(JSON.parse(receipt));
    expect(outline('tool_result', `"target_session_id" "wake_kind" ${'x'.repeat(17_000)}`, null, true)).toBe('');
  });

  it('finds markers after multibyte text and measures receipt limits in characters', () => {
    const label = '完成😀'.repeat(3000);
    const receipt = { target_session_id: 's', wake_kind: 'created', title: label };
    expect(outline('tool_result', receipt)).toEqual(receipt);
    expect(outline('tool_result', { ...receipt, title: label.repeat(2) })).toBe('');
    for (const token of ['xdt_image_url', 'xdt-file://file', 'cindy-media://asset', 'cindy_process_media']) {
      expect(outline('tool_result', label + token)).toBe(label + token);
    }
    expect(outline('tool_result', label + '<tool_use_error>')).toBe('<tool_use_error>');
    expect(outline('tool_result', label + '<tool_use_error>', { toolResultIsError: false })).toBe('');
    expect(outline('tool_result', label + '<tool_use_error>', null, true)).toBe('<tool_use_error>');
    expect(outline('tool_result', label + 'cindy-media://asset', null, true)).toBe(label + 'cindy-media://asset');
  });

  it('keeps document delivery metadata and file suppression without edit bodies', () => {
    const delivery = { toolName: 'cindy_mcp_call_tool', input: { server: 'documents', tool: 'render_pdf', args: { outPath: '/work/report.pdf', htmlPath: '/work/source.html' } } };
    expect(outline('tool_use', delivery)).toEqual(delivery);
    const content = outline('tool_use', { toolName: 'Edit', input: { file_path: '/work/code.ts', old_string: 'heavy', new_string: 'heavy' } });
    const projected = withHistoryArtifacts({ id: '1', clientId: '1', role: 'tool_use', content, createdAt: '2026-09-25T00:00:00Z' });
    expect(projected.historyArtifacts).toMatchObject([{ path: '/work/code.ts', exclude: 'command' }]);
    expect(JSON.stringify(content)).not.toContain('heavy');
  });
});

describe('history artifact inference cache (#5503)', () => {
  it('returns large output-bearing inputs intact without retaining them in the outline cache', async () => {
    const { toolUseOutlineCacheSize, resetCommandArtifactCache } = await import('../historyViewOutline');
    resetCommandArtifactCache();
    const input = { command: 'echo ok > /work/report.txt', outPath: '/work/report.txt', args: { data: '大'.repeat(8192) } };
    const content = outline('tool_use', { toolName: 'Bash', input });
    const row = { id: 'large', clientId: '1', role: 'tool_use' as const, content, createdAt: '2026-09-25T00:00:00Z' };
    const first = withHistoryArtifacts(row);
    expect(first.content).toMatchObject({ input });
    expect(first.historyArtifacts).toMatchObject([{ path: input.outPath }]);
    (first.content as { input: typeof input }).input.args.data = 'changed';
    expect(withHistoryArtifacts(row).content).toMatchObject({ input });
    expect(toolUseOutlineCacheSize()).toBe(0);
  });

  it('returns every output path without caching oversized path lists in either cache', async () => {
    const { commandArtifactCacheSize, toolUseOutlineCacheSize, resetCommandArtifactCache } = await import('../historyViewOutline');
    resetCommandArtifactCache();
    const paths = Array.from({ length: 12 }, (_, i) => `/work/${'a'.repeat(220)}-${i}.txt`);
    const command = paths.map(path => `echo ok > ${path}`).join(' ; ');
    const row = { id: 'many', clientId: '1', role: 'tool_use' as const, createdAt: '2026-09-25T00:00:00Z',
      content: { toolName: 'Bash', input: { command } } };
    expect(withHistoryArtifacts(row).historyArtifacts?.map(item => item.path)).toEqual(paths);
    expect(commandArtifactCacheSize()).toBe(0);
    expect(toolUseOutlineCacheSize()).toBe(0);
  });

  it('keeps long command previews cacheable and preserves split UTF-16 pairs', async () => {
    const { toolUseOutlineCacheSize, resetCommandArtifactCache } = await import('../historyViewOutline');
    resetCommandArtifactCache();
    const command = 'x'.repeat(255) + '🚀'.repeat(4096);
    const row = { id: 'flat', clientId: '1', role: 'tool_use' as const, createdAt: '2026-09-25T00:00:00Z',
      content: { toolName: 'Bash', input: { command, displayCommand: command } } };
    const preview = command.slice(0, 256);
    for (let i = 0; i < 2; i++) {
      expect(withHistoryArtifacts(row).content.input).toEqual({ command: preview, displayCommand: preview });
    }
    expect(toolUseOutlineCacheSize()).toBe(1);
  });

  it('infers command artifacts once per immutable row and keys on command text', async () => {
    const { commandArtifactCacheSize, resetCommandArtifactCache } = await import('../historyViewOutline');
    resetCommandArtifactCache();
    const command = `echo '${'x'.repeat(200000)}' > /work/cached-report.txt`;
    const content = outline('tool_use', { toolName: 'Bash', input: { command } });
    const row = { id: 'row-1', clientId: '1', role: 'tool_use' as const, content, createdAt: '2026-09-25T00:00:00Z' };
    const first = withHistoryArtifacts(row);
    expect(first.historyArtifacts).toMatchObject([{ path: '/work/cached-report.txt', source: 'command' }]);
    expect(commandArtifactCacheSize()).toBe(1);
    const started = performance.now();
    for (let index = 0; index < 50; index += 1) withHistoryArtifacts(row);
    expect(performance.now() - started).toBeLessThan(500);
    expect(commandArtifactCacheSize()).toBe(1);
    const changed = outline('tool_use', { toolName: 'Bash', input: { command: 'echo ok > /work/other.txt' } });
    expect(withHistoryArtifacts({ ...row, content: changed }).historyArtifacts).toMatchObject([{ path: '/work/other.txt' }]);
    expect(commandArtifactCacheSize()).toBe(2);
    const again = withHistoryArtifacts(row);
    again.historyArtifacts!.length = 0;
    expect(withHistoryArtifacts(row).historyArtifacts).toHaveLength(1);
    resetCommandArtifactCache();
  });

  it('reuses whole tool_use outline results without serving stale data on equal-length middle rewrites', async () => {
    const { toolUseOutlineCacheSize, resetCommandArtifactCache } = await import('../historyViewOutline');
    resetCommandArtifactCache();
    const tail = ' # ' + 'z'.repeat(30);
    const firstCmd = `echo a > /work/first-out.txt${tail}`;
    const secondCmd = `echo b > /work/secon-out.txt${tail}`;
    expect(firstCmd.length).toBe(secondCmd.length);
    const sharedStamp = `${firstCmd.length}:same-tail`;
    const firstRow = {
      id: 'rewrite-1',
      clientId: 'c1',
      role: 'tool_use' as const,
      toolUseId: 'tu-1',
      content: outline('tool_use', { toolName: 'Bash', toolUseId: 'tu-1', input: { command: firstCmd } }),
      createdAt: '2026-12-01T00:00:00Z',
      historyContentStamp: sharedStamp,
    };
    const first = withHistoryArtifacts(firstRow);
    expect(first.historyArtifacts).toMatchObject([{ path: '/work/first-out.txt', source: 'command' }]);
    expect(toolUseOutlineCacheSize()).toBe(1);

    const firstInput = (first.content as { input: Record<string, unknown> }).input;
    firstInput.command = 'poisoned';
    if (Array.isArray(firstInput.changes)) firstInput.changes.push({ path: 'poisoned' });
    const hit = withHistoryArtifacts(firstRow);
    const hitInput = (hit.content as { input: Record<string, unknown> }).input;
    expect(hitInput.command).toBe(firstCmd.slice(0, 256));
    expect(hitInput.changes).toEqual([]);
    expect(toolUseOutlineCacheSize()).toBe(1);

    const rewrittenRow = {
      ...firstRow,
      content: outline('tool_use', { toolName: 'Bash', toolUseId: 'tu-1', input: { command: secondCmd } }),
    };
    const rewritten = withHistoryArtifacts(rewrittenRow);
    expect(rewritten.historyArtifacts).toMatchObject([{ path: '/work/secon-out.txt', source: 'command' }]);
    expect(toolUseOutlineCacheSize()).toBe(2);
    resetCommandArtifactCache();
  });
});
