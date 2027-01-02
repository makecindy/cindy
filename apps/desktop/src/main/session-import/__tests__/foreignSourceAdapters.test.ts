import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { zstdCompressSync } from 'node:zlib';

import { utilityProcess } from 'electron';
import { decodeDashedPath } from '../importDirectoryProcess';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { codexImportUserContentForDisplay } from '@cindy/maker-shared/interaction';
import { installImportRuntime } from '../sessionImportOwnership';
import * as desktopRuntime from '../sessionImportRuntime.desktop';

installImportRuntime(desktopRuntime);

import { drizzle } from 'drizzle-orm/better-sqlite3';
import { readShownCardClientIds } from '../../git-context/shownCards';
import * as dbClient from '../../localDb/client/current';
import { runSessionImportTransaction } from '../../localDb/worker/opHandlers/sessionImportTx';
import * as codexSessions from '../../maker-host/codex-local-sessions';
import { defaultClassifyEnv, groupFor } from '../classify';
import { peerEditionUserDataDirs } from '../peerEditions';
import { mergeScannedSessions, readExistingKeysFromDb, sdkKeysFor, type HistoricalSdkCacheState } from '../scan';
import { ampAdapter } from '../sources/amp';
import { antigravityAdapter } from '../sources/antigravity';
import { claudeAdapter } from '../sources/claude';
import { clineAdapter, kilocodeAdapter, roocodeAdapter } from '../sources/clineFamily';
import { codexAdapter } from '../sources/codex';
import { hasCindyInjection, hasCindyToolCall, isCindyToolName, stripCindyInjection } from '../sources/common';
import { copilotAdapter } from '../sources/copilot';
import { cursorAdapter } from '../sources/cursor';
import { deepseekAdapter } from '../sources/deepseek';
import { factoryAdapter } from '../sources/factory';
import { geminiAdapter } from '../sources/gemini';
import { gooseAdapter } from '../sources/goose';
import { kimiAdapter } from '../sources/kimi';
import { opencodeAdapter, parseOpenCodeMessage } from '../sources/opencode';
import { orcaAdapter } from '../sources/orca';
import { paseoAdapter } from '../sources/paseo';
import { piAdapter } from '../sources/pi';
import { qwenAdapter } from '../sources/qwen';
import { t3Adapter } from '../sources/t3';
import { workbuddyAdapter } from '../sources/workbuddy';
import { repairImportedSessionTitles } from '../titleRepair';
import type { NormalizedMessage, SourceAdapter, SourceSession } from '../types';
import { createMessageSink } from '../writer';

let home: string;
const project = () => path.join(home, 'work', 'my-app');
const dashedProject = () => project().replace(/^([A-Za-z]):/, '$1').replace(/[\\/]+/g, '-').replace(/^-+/, '');

async function put(rel: string, content: string | unknown[]): Promise<string> {
  const file = path.join(home, rel);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, Array.isArray(content) ? content.map((l) => JSON.stringify(l)).join('\n') + '\n' : content);
  return file;
}

function mockProjectDecoder(onRequest: (project: string) => string | null | undefined) {
  class Child extends EventEmitter {
    kill = vi.fn(() => true);
    postMessage(request: { encodedProject: string }) {
      this.emit('message', { started: true });
      const cwd = onRequest(request.encodedProject);
      if (cwd !== undefined) queueMicrotask(() => this.emit('message', cwd));
    }
  }
  return vi.spyOn(utilityProcess, 'fork').mockImplementation(() => new Child() as unknown as Electron.UtilityProcess);
}

async function readAll(adapter: SourceAdapter) {
  const listed = await adapter.list({ homeDir: home, cindyUserDataDir: null });
  const messages: Record<string, NormalizedMessage[]> = {};
  for (const s of listed.sessions) {
    messages[s.sourceSessionId] = [];
    for await (const m of adapter.read(s, { cindySessionId: 'x' })) messages[s.sourceSessionId]!.push(m);
  }
  return { listed, messages };
}

const brief = (ms: NormalizedMessage[]) => ms.map((m) => `${m.role}:${typeof m.content === 'string' ? m.content : JSON.stringify(m.content)}`);

beforeAll(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), 'cindy-import-fixtures-'));
  await mkdir(project(), { recursive: true });
});

afterAll(async () => {
  await rm(home, { recursive: true, force: true });
});

describe('foreign source adapters', () => {
  it('excludes only marked Codex compaction output from discovery and imported history', async () => {
    const codexHome = path.join(home, 'codex-compaction');
    const threadId = '019dcd5a-6e54-7960-95e0-000000000081';
    const internalId = '019dcd5a-6e54-7960-95e0-000000000082';
    const rollout = (id: string) => `codex-compaction/sessions/rollout-2026-12-24T10-00-00-${id}.jsonl`;
    const header = (id: string) => ({ type: 'session_meta', payload: { id, cwd: project(), source: 'vscode' } });
    const reasoning = (text: string) => ({ type: 'response_item', payload: {
      type: 'reasoning', summary: [{ type: 'summary_text', text }],
    } });
    const reply = (text: string) => ({ type: 'response_item', payload: {
      type: 'message', role: 'assistant', content: [{ type: 'output_text', text }],
    } });
    const internal = [reasoning('working notes'), reply('summary')].map(item => ({
      ...item, metadata: { compaction_output: true },
    }));
    await put(rollout(internalId), [header(internalId), ...internal]);
    await put(rollout(threadId), [
      header(threadId), reasoning('working notes'), reply('before'), ...internal,
      { type: 'compacted', payload: { message: 'summary' } },
      { ...reply('summary'), metadata: { compaction_output: false } },
    ]);
    const discovery = vi.spyOn(codexSessions, 'discoverExternalCodexHomesSync').mockReturnValue([codexHome]);
    try {
      const { messages } = await readAll(codexAdapter);
      expect(messages[internalId]).toBeUndefined();
      expect(brief(messages[threadId]!)).toEqual([
        'thinking:{"text":"working notes","durationMs":0,"isRedacted":false}', 'assistant:before', 'assistant:summary',
      ]);
    } finally { discovery.mockRestore(); }
  });

  it.each(['claude', 'codex'])('keeps JSONL separators inside %s messages', async (source) => {
    const id = '019dcd5a-6e54-7960-95e0-000000000614';
    const texts = ['before', 'first\u2028second', 'third\u2029fourth', 'after'];
    const config = path.join(home, 'separator-' + source);
    const previous = process.env.CLAUDE_CONFIG_DIR;
    const discovery = vi.spyOn(codexSessions, 'discoverExternalCodexHomesSync').mockReturnValue([config]);
    try {
      if (source === 'claude') {
        process.env.CLAUDE_CONFIG_DIR = config;
        await put('separator-claude/projects/-work-lines/' + id + '.jsonl', texts.map((content, i) => ({
          entrypoint: 'cli', cwd: project(), sessionId: id, type: 'user', timestamp: new Date(1700000000000 + i).toISOString(),
          message: { role: 'user', content },
        })));
      } else {
        await put('separator-codex/sessions/rollout-2026-11-12T10-00-00-' + id + '.jsonl', [
          { type: 'session_meta', payload: { id, cwd: project(), source: 'vscode' } },
          ...texts.map(text => ({ type: 'response_item', payload: {
            type: 'message', role: 'user', content: [{ type: 'input_text', text }],
          } })),
        ]);
      }
      const { messages } = await readAll(source === 'claude' ? claudeAdapter : codexAdapter);
      expect(brief(messages[id]!)).toEqual(texts.map(text => 'user:' + text));
    } finally {
      discovery.mockRestore();
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previous;
    }
  });

  it('reads native question replies through the Codex importer and formats them when read from history', async () => {
    const threadId = '019dcd5a-6e54-7960-95e0-000000000099';
    const reply = '<send_user_message_question_reply>\n[{"questionItemId":"synthetic-id","question":"继续吗？","answer":"继续"}]\n</send_user_message_question_reply>';
    const ordinary = '请检查当前进度。';
    const rollout = await put(`codex-questions/sessions/rollout-2026-11-12T10-00-00-${threadId}.jsonl`, [
      { type: 'session_meta', payload: { id: threadId, cwd: project(), source: 'vscode' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: ordinary }] } },
      { type: 'response_item', payload: { type: 'function_call', name: 'request_user_input_async', call_id: 'synthetic-call',
        arguments: JSON.stringify({ questions: [{ title: '继续吗？', options: ['继续', '暂停'] }] }) } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: reply }] } },
    ]);
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, list_preview TEXT, list_preview_role TEXT, list_message_count INTEGER);
      CREATE TABLE messages (id TEXT PRIMARY KEY, client_id TEXT, session_id TEXT, role TEXT, content TEXT,
        tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, created_at INTEGER, rewind_at INTEGER, UNIQUE(session_id, client_id));
    `);
    const client = vi.spyOn(dbClient, 'getDbClient').mockReturnValue({
      tx: async (_name: string, args: unknown) => runSessionImportTransaction(db, args),
    } as ReturnType<typeof dbClient.getDbClient>);
    const discovery = vi.spyOn(codexSessions, 'discoverExternalCodexHomesSync').mockReturnValue([path.dirname(path.dirname(rollout))]);
    try {
      const { sessions } = await codexAdapter.list({ homeDir: home, cindyUserDataDir: null });
      const sessionId = 'imp-codex-0123456789abcdef01234567';
      const sink = createMessageSink({ sessionId, agentKind: 'codex' });
      for await (const m of codexAdapter.read(sessions.find((s) => s.sourceSessionId === threadId)!, { cindySessionId: sessionId })) {
        await sink.push(m);
      }
      await sink.flush();

      const rows = db.prepare("SELECT client_id AS clientId, content FROM messages WHERE role = 'user' ORDER BY created_at").all() as
        Array<{ clientId: string; content: string }>;
      expect(rows.map(({ content }) => JSON.parse(content))).toEqual([ordinary, reply]);
      expect(rows.map(({ content, clientId }) => codexImportUserContentForDisplay(clientId, JSON.parse(content))))
        .toEqual([{ text: ordinary }, { text: '> 继续吗？\n\n继续' }]);
    } finally {
      discovery.mockRestore();
      client.mockRestore();
      db.close();
    }
  });

  it.each(['before a later batch failed', 'but its own reply was lost'])('finds cards from the part of an import that was saved %s', async outcome => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, list_preview TEXT, list_preview_role TEXT, list_message_count INTEGER);
      CREATE TABLE messages (id TEXT PRIMARY KEY, client_id TEXT, session_id TEXT, role TEXT, content TEXT,
        tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, created_at INTEGER, rewind_at INTEGER, UNIQUE(session_id, client_id));
    `);
    let batches = 0;
    const fake = {
      drizzle: drizzle(db),
      tx: async (_name: string, args: unknown) => {
        if ((batches += 1) > 1) throw new Error('disk full');
        const saved = runSessionImportTransaction(db, args);
        if (outcome === 'but its own reply was lost') throw new Error('reply lost');
        return saved;
      },
    } as unknown as ReturnType<typeof dbClient.getDbClient>;
    const client = vi.spyOn(dbClient, 'getDbClient').mockReturnValue(fake);
    try {
      const shown = () => readShownCardClientIds(fake, 'session', null, () => true);
      expect(await shown()).toEqual(new Map());
      const sink = createMessageSink({ sessionId: 'session', agentKind: 'codex' });
      await sink.push({ key: 'card', role: 'tool_result', content: { ok: true, xdt_card_id: 'card-imported' }, createdAt: 1 } as NormalizedMessage);
      if (outcome === 'but its own reply was lost') {
        await expect(sink.flush()).rejects.toThrow('reply lost');
      } else {
        await sink.flush();
        await sink.push({ key: 'rest', role: 'user', content: 'rest', createdAt: 2 });
        await expect(sink.flush()).rejects.toThrow('disk full');
      }
      expect([...(await shown())!.keys()]).toEqual(['card-imported']);
    } finally {
      client.mockRestore();
      db.close();
    }
  });

  it('Codex fills missing state metadata from rollouts without inventing a home directory or listing subagents', async () => {
    const codexHome = path.join(home, '.codex');
    await mkdir(codexHome, { recursive: true });
    const db = new Database(path.join(codexHome, 'state_5.sqlite'));
    db.exec('CREATE TABLE threads (id TEXT, cwd TEXT, thread_source TEXT, source TEXT, title TEXT, rollout_path TEXT, updated_at INTEGER)');
    const insert = db.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?,?)');
    const id = (n: number) => `019dcd5a-6e54-7960-95e0-${String(n).padStart(12, '0')}`;
    const rollout = (n: number) => `.codex/sessions/rollout-2026-11-12T10-00-00-${id(n)}.jsonl`;
    const cases = [
      { n: 1, cwd: '', metaCwd: project(), source: 'vscode', title: '' },
      { n: 2, cwd: null, metaCwd: path.join(home, 'work', 'another-app'), source: 'vscode', title: 'Named project', compressed: true },
      { n: 3, cwd: project(), metaCwd: path.join(home, 'old-project'), source: 'vscode', title: 'Keep database cwd' },
      { n: 4, cwd: '', metaCwd: '', source: 'vscode', title: 'Unknown directory' },
      { n: 5, cwd: '', metaCwd: project(), source: { subagent: { spawn: { parent_thread_id: id(1) } } }, title: 'Internal child' },
      { n: 6, cwd: project(), metaCwd: project(), source: 'subagent', title: 'Internal child with cwd', compressed: true },
      { n: 7, cwd: null, metaCwd: project(), source: 'vscode', title: '', paginated: true },
      { n: 8, cwd: '', metaCwd: project(), source: 'voice_chat', title: 'User voice conversation' },
    ];
    for (const c of cases) {
      const lines = [
        { type: 'session_meta', payload: { id: id(c.n), cwd: c.metaCwd, source: c.source,
          ...(c.paginated ? { history_mode: 'paginated', history_base: { thread_id: id(1), end_byte_offset: 1 } } : {}) } },
        ...(!c.paginated ? [{ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `Question ${c.n}` }] } }] : []),
      ];
      const file = await put(rollout(c.n) + (c.compressed ? '.zst' : ''), '');
      const content = lines.map((line) => JSON.stringify(line)).join('\n') + '\n';
      await writeFile(file, c.compressed ? zstdCompressSync(Buffer.from(content)) : content);
      insert.run(id(c.n), c.cwd, null, 'vscode', c.title, path.join(home, rollout(c.n)), 1000);
    }
    await put(rollout(5).replace('.jsonl', `_${id(50)}.jsonl`), [
      { type: 'session_meta', payload: { id: id(5), cwd: project(), source: 'subagent' } },
    ]);
    for (const n of [9, 10]) {
      const file = await put(rollout(n), 'not valid json\n');
      insert.run(id(n), n === 9 ? '' : project(), null, 'vscode', 'Damaged rollout', file, 1000);
    }
    insert.run(id(11), '', null, 'vscode', 'Missing rollout', path.join(home, rollout(11)), 1000);
    db.close();
    const discovery = vi.spyOn(codexSessions, 'discoverExternalCodexHomesSync').mockReturnValue([codexHome]);
    try {
      const listed = await codexAdapter.list({ homeDir: home, cindyUserDataDir: null });
      const byId = new Map(listed.sessions.map((s) => [s.sourceSessionId, s]));
      expect.soft(listed.internalCount).toBe(2);
      expect.soft(listed.unreadableCount).toBe(1);
      expect.soft(byId.has(id(5))).toBe(false);
      expect.soft(byId.has(id(6))).toBe(false);
      expect.soft(byId.has(id(11))).toBe(false);
      for (const n of [1, 3, 7, 8, 10]) expect.soft(byId.get(id(n))?.cwd).toBe(project());
      expect.soft(byId.get(id(2))?.cwd).toBe(path.join(home, 'work', 'another-app'));
      for (const n of [4, 9]) {
        expect.soft(byId.get(id(n))?.cwd).toBeNull();
        expect.soft(byId.get(id(n))?.dialogue).toBe(true);
      }
      const env = { ...defaultClassifyEnv({ appDataDir: null, dialogueRoots: [] }), homeDir: home };
      const groups = [1, 2, 4].map((n) => {
        const s = byId.get(id(n))!;
        return groupFor(s.cwd, s.dialogue === true, env);
      });
      expect.soft(groups.map((g) => g.groupName)).toEqual(['my-app', 'another-app', '']);
      expect.soft(groups[2]!.dialogue).toBe(true);
      const messages: NormalizedMessage[] = [];
      for await (const m of codexAdapter.read(byId.get(id(2))!, { cindySessionId: 'test-import' })) messages.push(m);
      expect.soft(brief(messages)).toEqual(['user:Question 2']);
      const sourceDb = new Database(path.join(codexHome, 'state_5.sqlite'), { readonly: true });
      try { expect.soft(sourceDb.prepare('SELECT cwd FROM threads WHERE id = ?').get(id(1))).toEqual({ cwd: '' }); }
      finally { sourceDb.close(); }
    } finally { discovery.mockRestore(); }
  });

  it('Codex caps an overlong thread title at the device task title limit', async () => {
    const codexHome = path.join(home, 'codex-long-title');
    await mkdir(codexHome, { recursive: true });
    const db = new Database(path.join(codexHome, 'state_5.sqlite'));
    db.exec('CREATE TABLE threads (id TEXT, cwd TEXT, thread_source TEXT, source TEXT, title TEXT, rollout_path TEXT, updated_at INTEGER)');
    const threadId = '019dcd5a-6e54-7960-95e0-000000000099';
    const rollout = `.codex/sessions/rollout-2026-11-12T10-00-00-${threadId}.jsonl`;
    const file = await put(rollout, [
      { type: 'session_meta', payload: { id: threadId, cwd: project(), source: 'vscode' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Question' }] } },
    ]);
    db.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?,?)').run(
      threadId, project(), null, 'vscode', 'a'.repeat(600), file, 1000,
    );
    db.close();
    const discovery = vi.spyOn(codexSessions, 'discoverExternalCodexHomesSync').mockReturnValue([codexHome]);
    try {
      const listed = await codexAdapter.list({ homeDir: home, cindyUserDataDir: null });
      const found = listed.sessions.find((s) => s.sourceSessionId === threadId);
      expect(found?.title).toHaveLength(512);
      expect(found?.title).toBe('a'.repeat(512));
    } finally { discovery.mockRestore(); }
  });

  it('Gemini CLI folds overwrites, patches and rewinds and maps the project folder', async () => {
    await put('.gemini/projects.json', JSON.stringify({ projects: { [project()]: 'my-app' } }));
    await put('.gemini/tmp/my-app/chats/session-2026-10-30T10-00-abcd1234.jsonl', [
      { sessionId: 'g1', projectHash: 'h', startTime: '2026-10-30T10:00:00Z', lastUpdated: '2026-10-30T10:05:00Z', kind: 'main' },
      { id: 'u1', timestamp: '2026-10-30T10:00:01Z', type: 'user', content: [{ text: 'fix the bug' }] },
      { id: 'a1', timestamp: '2026-10-30T10:00:02Z', type: 'gemini', content: 'draft' },
      { id: 'a1', timestamp: '2026-10-30T10:00:02Z', type: 'gemini', content: 'final answer', toolCalls: [{ id: 'c1', name: 'read_file', args: { file_path: 'x' }, result: [{ functionResponse: { id: 'c1', name: 'read_file', response: { output: 'file body' } } }] }] },
      { id: 'u2', timestamp: '2026-10-30T10:01:00Z', type: 'user', content: 'try something else' },
      { id: 'a2', timestamp: '2026-10-30T10:01:01Z', type: 'gemini', content: 'abandoned' },
      { $rewindTo: 'u2' },
      { $set: { summary: 'Fix the login bug' } },
    ]);
    await put('.gemini/tmp/my-app/chats/g1/sub-1.jsonl', [{ sessionId: 's1', kind: 'subagent' }]);
    const { listed, messages } = await readAll(geminiAdapter);
    expect(listed.internalCount).toBe(1);
    expect(listed.sessions.map((s) => [s.sourceSessionId, s.title, s.cwd])).toEqual([['g1', 'Fix the login bug', project()]]);
    expect(brief(messages.g1!)).toEqual([
      'user:fix the bug',
      'assistant:final answer',
      'tool_use:{"toolUseId":"c1","toolName":"read_file","input":{"file_path":"x"}}',
      'tool_result:file body',
    ]);
  });

  it('Qwen Code follows the active branch so rewound turns are dropped', async () => {
    const base = { sessionId: 'q', cwd: project(), version: '1' };
    await put(`.qwen/projects/-work-my-app/chats/${'1'.repeat(8)}-0000-0000-0000-000000000000.jsonl`, [
      { ...base, uuid: 'injected', parentUuid: null, timestamp: '2026-10-30T09:59:59Z', type: 'user', message: { role: 'user', parts: [{ text: '<system-reminder data-role="user-context">Injected context</system-reminder>' }] } },
      { ...base, uuid: 'u1', parentUuid: 'injected', timestamp: '2026-10-30T10:00:00Z', type: 'user', message: { role: 'user', parts: [{ text: 'hello' }] } },
      { ...base, uuid: 'a1', parentUuid: 'u1', timestamp: '2026-10-30T10:00:01Z', type: 'assistant', message: { role: 'model', parts: [{ text: 'thinking…', thought: true }, { functionCall: { id: 'c1', name: 'ls', args: {} } }] } },
      { ...base, uuid: 't1', parentUuid: 'a1', timestamp: '2026-10-30T10:00:02Z', type: 'tool_result', message: { role: 'user', parts: [{ functionResponse: { id: 'c1', name: 'ls', response: { output: 'a b' } } }] } },
      { ...base, uuid: 'u2', parentUuid: 't1', timestamp: '2026-10-30T10:01:00Z', type: 'user', message: { role: 'user', parts: [{ text: 'rewound question' }] } },
      { ...base, uuid: 'r1', parentUuid: 't1', timestamp: '2026-10-30T10:02:00Z', type: 'system', subtype: 'rewind', systemPayload: { truncatedCount: 1 } },
      { ...base, uuid: 'u3', parentUuid: 'r1', timestamp: '2026-10-30T10:02:01Z', type: 'user', message: { role: 'user', parts: [{ text: 'new question' }] } },
      { ...base, uuid: 'x1', parentUuid: 'u3', timestamp: '2026-10-30T10:02:02Z', type: 'system', subtype: 'ui_telemetry' },
    ]);
    await put('.qwen/projects/-work-my-app/subagents/q/agent-1.jsonl', [{ uuid: 'z' }]);
    const { listed, messages } = await readAll(qwenAdapter);
    expect(listed.internalCount).toBe(1);
    expect(listed.sessions.map((s) => s.title)).toEqual(['hello']);
    expect(listed.sessions[0]!.cwd).toBe(project());
    expect(brief(Object.values(messages)[0]!)).toEqual([
      'user:hello',
      'thinking:{"text":"thinking…","durationMs":0,"isRedacted":false}',
      'tool_use:{"toolUseId":"c1","toolName":"ls","input":{}}',
      'tool_result:a b',
      'user:new question',
    ]);
  });

  it('OpenCode reads its SQLite store, counts subtask sessions and drops reverted messages', async () => {
    vi.stubEnv('XDG_DATA_HOME', undefined);
    vi.stubEnv('OPENCODE_DB', undefined);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    await mkdir(path.join(home, '.local/share/opencode'), { recursive: true });
    const db = new Database(path.join(home, '.local/share/opencode/opencode.db'));
    db.exec(`
      CREATE TABLE session (id TEXT, project_id TEXT, parent_id TEXT, directory TEXT, title TEXT, revert TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER);
      CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    `);
    db.pragma('journal_mode = WAL');
    const insS = db.prepare('INSERT INTO session VALUES (?,?,?,?,?,?,?,?,?)');
    insS.run('ses_1', 'p', null, project(), 'Build pricing page', JSON.stringify({ messageID: 'msg_3' }), 1000, 5000, null);
    insS.run('ses_2', 'p', 'ses_1', project(), 'subtask', null, 2000, 3000, null);
    const insM = db.prepare('INSERT INTO message VALUES (?,?,?,?,?)');
    const insP = db.prepare('INSERT INTO part VALUES (?,?,?,?,?)');
    insM.run('msg_1', 'ses_1', 1100, 1100, JSON.stringify({ role: 'user' }));
    insP.run('prt_1', 'msg_1', 'ses_1', 1100, JSON.stringify({ type: 'text', text: 'make a pricing page' }));
    insP.run('prt_2', 'msg_1', 'ses_1', 1100, JSON.stringify({ type: 'text', text: '<file contents>', synthetic: true }));
    insM.run('msg_2', 'ses_1', 1200, 1200, JSON.stringify({ role: 'assistant' }));
    insP.run('prt_3', 'msg_2', 'ses_1', 1200, JSON.stringify({ type: 'tool', callID: 't1', tool: 'write', state: { status: 'completed', input: { path: 'a' }, output: 'ok', time: { start: 1201, end: 1202 } } }));
    insP.run('prt_4', 'msg_2', 'ses_1', 1203, JSON.stringify({ type: 'text', text: 'done' }));
    insM.run('msg_3', 'ses_1', 1300, 1300, JSON.stringify({ role: 'user' }));
    insP.run('prt_5', 'msg_3', 'ses_1', 1300, JSON.stringify({ type: 'text', text: 'reverted ask' }));
    db.close();
    const { listed, messages } = await readAll(opencodeAdapter);
    expect(listed.internalCount).toBe(1);
    expect(listed.sessions.map((s) => [s.sourceSessionId, s.title, s.cwd])).toEqual([['ses_1', 'Build pricing page', project()]]);
    expect(brief(messages.ses_1!)).toEqual([
      'user:make a pricing page',
      'tool_use:{"toolUseId":"t1","toolName":"write","input":{"path":"a"}}',
      'tool_result:ok',
      'assistant:done',
    ]);
  });

  it('OpenCode decodes local file URLs with spaces and escapes on Windows and POSIX while rejecting non-local, plain, and malformed URLs', () => {
    const winPath = 'D:\\work space\\repo\\image #1.png';
    const winMsgs = parseOpenCodeMessage({
      id: 'm-win',
      role: 'user',
      createdAt: 1000,
      data: {},
      parts: [
        { type: 'text', text: 'check images' },
        { type: 'file', mime: 'image/png', url: pathToFileURL(winPath, { windows: true }).href },
        { type: 'file', mime: 'image/png', url: 'file://localhost/D:/work%20space/repo/image%20%231%2520copy.png' },
        { type: 'file', mime: 'image/png', url: 'file://server/share/image.png' },
        { type: 'file', mime: 'image/png', url: 'file:////server/share/image.png' },
        { type: 'file', mime: 'image/png', url: 'file:///D:/bad%ZZ.png' },
        { type: 'file', mime: 'image/png', url: 'file:///D:/nul%00.png' },
        { type: 'file', mime: 'image/png', url: 'file:///D:/image.png?v=1' },
        { type: 'file', mime: 'image/png', url: winPath },
      ],
    }, { windows: true });
    expect(winMsgs[0]?.images).toEqual([
      { mimeType: 'image/png', filePath: winPath },
      { mimeType: 'image/png', filePath: 'D:\\work space\\repo\\image #1%20copy.png' },
    ]);

    const posixPath = '/tmp/work space/repo/image #1.png';
    const posixMsgs = parseOpenCodeMessage({
      id: 'm-posix',
      role: 'user',
      createdAt: 1000,
      data: {},
      parts: [
        { type: 'text', text: 'check images' },
        { type: 'file', mime: 'image/png', url: pathToFileURL(posixPath, { windows: false }).href },
        { type: 'file', mime: 'image/png', url: 'file://server/share/image.png' },
        { type: 'file', mime: 'image/png', url: 'file:////server/share/image.png' },
        { type: 'file', mime: 'image/png', url: 'file:///tmp/bad%ZZ.png' },
        { type: 'file', mime: 'image/png', url: posixPath },
      ],
    }, { windows: false });
    expect(posixMsgs[0]?.images).toEqual([
      { mimeType: 'image/png', filePath: posixPath },
    ]);
  });

  it('Kimi Code applies undo from wire events; Kimi CLI maps the folder from kimi.json', async () => {
    const dir = '.kimi-code/sessions/wd_my-app_abc/k1';
    await put(`${dir}/state.json`, JSON.stringify({ id: 'k1', title: 'Clean billing events', cwd: project(), createdAt: 1000, updatedAt: 2000, agents: { main: { type: 'main' }, 'agent-1': { type: 'sub' } } }));
    await put(`${dir}/agents/main/wire.jsonl`, [
      { type: 'metadata', protocol_version: '1.5' },
      { type: 'context.append_message', agentId: 'main', time: 1100, message: { role: 'user', content: [{ type: 'text', text: 'dedupe events' }] } },
      { type: 'context.append_message', agentId: 'main', time: 1200, message: { role: 'assistant', content: [{ type: 'think', think: 'plan' }, { type: 'text', text: 'first try' }], toolCalls: [] } },
      { type: 'context.undo', count: 1, time: 1250 },
      { type: 'context.append_message', agentId: 'main', time: 1300, message: { role: 'assistant', content: [{ type: 'text', text: 'second try' }], toolCalls: [{ type: 'function', id: 'c1', name: 'sql', arguments: '{"q":"select 1"}' }] } },
      { type: 'context.append_message', agentId: 'main', time: 1400, message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: '1' }] } },
    ]);
    const md5 = (await import('node:crypto')).createHash('md5').update(project()).digest('hex');
    await put('.kimi/kimi.json', JSON.stringify({ work_dirs: [{ path: project(), kaos: 'local' }] }));
    await put(`.kimi/sessions/${md5}/c1/context.jsonl`, [
      { role: '_system_prompt', content: 'sys' },
      { role: 'user', content: 'hi from cli' },
      { role: 'user', content: '<system>CHECKPOINT 1</system>' },
      { role: 'assistant', content: 'hello' },
    ]);
    const { listed, messages } = await readAll(kimiAdapter);
    expect(listed.internalCount).toBe(1);
    expect(listed.sessions.map((s) => [s.sourceSessionId, s.cwd])).toEqual([['k1', project()], ['cli:c1', project()]]);
    expect(brief(messages.k1!)).toEqual([
      'user:dedupe events',
      'assistant:second try',
      'tool_use:{"toolUseId":"c1","toolName":"sql","input":{"q":"select 1"}}',
      'tool_result:1',
    ]);
    expect(brief(messages['cli:c1']!)).toEqual(['user:hi from cli', 'assistant:hello']);
  });

  it('DeepSeek Harness reads the newest generation and skips the inherited fork prefix', async () => {
    const dir = '.dsh/sessions/--work-my-app--/d1';
    await put(`${dir}/session.v3.jsonl`, [{ type: 'session', version: 3, id: 'd1', createdAt: 1, cwd: project() }]);
    await put(`${dir}/session.v4.jsonl`, [
      { type: 'session', version: 4, id: 'd1', createdAt: 1000, cwd: project(), isSeeded: true, delegationDepth: 0 },
      { type: 'user/message', seq: 1, time: 1001, data: { id: 'm0', role: 'user', content: [{ type: 'text', text: 'inherited' }], source: { kind: 'user' } } },
      { type: 'session/end-seed', seq: 2, time: 1002, data: { inherited: true } },
      { type: 'user/message', seq: 3, time: 1100, data: { id: 'm1', role: 'user', content: [{ type: 'text', text: 'sum tokens' }], source: { kind: 'user' } } },
      { type: 'assistant/message', seq: 4, time: 1200, data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: 'r' }, { type: 'tool-call', id: 'k1', name: 'sql', arguments: '{}' }] } } },
      { type: 'tool/call', seq: 5, time: 1201, data: { callId: 'k1', name: 'sql', arguments: '{}' } },
      { type: 'tool/result', seq: 6, time: 1300, data: { message: { role: 'tool', toolCallId: 'k1', content: [{ type: 'text', text: '42' }] } } },
      { type: 'session/title', seq: 7, time: 1301, data: { title: 'Token totals' } },
    ]);
    await put('.dsh/sessions/--work-my-app--/d2/session.v4.jsonl', [{ type: 'session', version: 4, id: 'd2', createdAt: 1, origin: 'subagent', delegationDepth: 1 }]);
    const { listed, messages } = await readAll(deepseekAdapter);
    expect(listed.internalCount).toBe(1);
    expect(listed.sessions.map((s) => [s.sourceSessionId, s.title, s.cwd])).toEqual([['d1', 'Token totals', project()]]);
    expect(brief(messages.d1!)).toEqual([
      'user:sum tokens',
      'thinking:{"text":"r","durationMs":0,"isRedacted":false}',
      'tool_use:{"toolUseId":"k1","toolName":"sql","input":{}}',
      'tool_result:42',
    ]);
  });

  it.each([
    ['Cursor', cursorAdapter, async () => {
      const dir = `.cursor/projects/${dashedProject()}/agent-transcripts`;
      await put(`${dir}/c1/c1.jsonl`, [
        { role: 'user', message: { content: [{ type: 'text', text: '<timestamp>2026-10-30T10:00:00Z</timestamp>\n<user_query>\nfix dark mode\n</user_query>' }] } },
        { role: 'assistant', message: { content: [{ type: 'text', text: 'on it' }, { type: 'tool_use', name: 'Edit', input: { path: 'a' } }] } },
        { type: 'turn_ended', status: 'ok' },
      ]);
      await put(`${dir}/c1/subagents/s1.jsonl`, [{ role: 'user', message: { content: [] } }]);
      await put(`${dir}/c2/c2.jsonl`, [{ type: 'turn_ended', status: 'error' }]);
    }, ['user:fix dark mode', 'assistant:on it', 'tool_use']],
    ['Factory', factoryAdapter, async () => {
      await put(`.factory/sessions/${dashedProject()}/f1.jsonl`, [
        { type: 'session_start', id: 'f1', title: 'Nightly export', cwd: project(), version: 2 },
        { type: 'message', id: 'm1', timestamp: '2026-10-30T10:00:00Z', message: { role: 'user', content: 'add nightly export' } },
        { type: 'message', id: 'm2', timestamp: '2026-10-30T10:00:01Z', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', id: 't1', name: 'Write', input: {} }] } },
        { type: 'message', id: 'm3', timestamp: '2026-10-30T10:00:02Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'written' }] } },
        { type: 'message', id: 'm4', timestamp: '2026-10-30T10:00:03Z', message: { role: 'user', content: '<system-reminder>todo list empty</system-reminder>' } },
        { type: 'message', id: 'm5', timestamp: '2026-10-30T10:00:04Z', message: { role: 'user', content: '<request>fix login</request>' } },
      ]);
    }, ['user:add nightly export', 'assistant:ok', 'tool_use', 'tool_result:written', 'user:<request>fix login</request>']],
    ['WorkBuddy', workbuddyAdapter, async () => {
      await put('.workbuddy/projects/-work-my-app/w1.jsonl', [
        { type: 'message', role: 'user', sessionId: 'w1', cwd: project(), timestamp: 1000, content: [{ type: 'input_text', text: '<system-reminder>x</system-reminder>' }], providerData: { skipRun: true } },
        { type: 'message', role: 'user', sessionId: 'w1', cwd: project(), timestamp: 1001, content: [{ type: 'input_text', text: 'compare cloud prices' }] },
        { type: 'function_call', callId: 'k', name: 'search', arguments: '{"q":"vps"}', timestamp: 1002 },
        { type: 'function_call_result', callId: 'k', status: 'completed', output: { type: 'text', text: 'results' }, timestamp: 1003 },
        { type: 'message', role: 'assistant', sessionId: 'w1', timestamp: 1004, content: [{ type: 'output_text', text: 'here is a table' }] },
        { type: 'topic', topic: 'Cloud prices' },
      ]);
    }, ['user:compare cloud prices', 'tool_use', 'tool_result:results', 'assistant:here is a table']],
  ] as const)('%s lists real conversations only and reads them in order', async (_name, adapter, setup, expected) => {
    await setup();
    const decoder = mockProjectDecoder(decodeDashedPath);
    const { listed, messages } = await readAll(adapter).finally(() => decoder.mockRestore());
    expect(listed.sessions).toHaveLength(1);
    expect(path.resolve(listed.sessions[0]!.cwd!)).toBe(project());
    expect(brief(Object.values(messages)[0]!).map((m) => (m.startsWith('tool_use') ? 'tool_use' : m))).toEqual(expected);
  });

  it('bounds a silent mapped-drive decoder at the Cursor adapter entry', async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), 'cursor-import-'));
    const dir = path.join(sandbox, '.cursor', 'projects', 'Z-repo', 'agent-transcripts');
    await mkdir(dir, { recursive: true });
    const line = JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: 'fixture' }] } });
    await Promise.all(['one', 'two'].map(id => writeFile(path.join(dir, id + '.jsonl'), line)));
    const started = Promise.withResolvers<string>();
    const decoder = mockProjectDecoder(name => { started.resolve(name); return undefined; });
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const listing = cursorAdapter.list({ homeDir: sandbox, cindyUserDataDir: null });
      expect(await started.promise).toBe('Z-repo');
      await vi.advanceTimersByTimeAsync(2000);
      const result = await listing;
      expect(result.sessions.filter(s => ['one', 'two'].includes(s.sourceSessionId)).map(s => s.cwd)).toEqual([null, null]);
      expect(decoder).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      decoder.mockRestore();
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it('leaves out every Cursor session of a project whose helper crashed before looking', async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), 'cursor-import-'));
    const dir = path.join(sandbox, '.cursor', 'projects', 'Z-repo', 'agent-transcripts');
    await mkdir(dir, { recursive: true });
    const line = JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: 'fixture' }] } });
    await Promise.all(['one', 'two'].map(id => writeFile(path.join(dir, id + '.jsonl'), line)));
    const decoder = vi.spyOn(utilityProcess, 'fork').mockImplementation(() => {
      const child = new EventEmitter();
      return Object.assign(child, { kill: () => true, postMessage: () => child.emit('exit', 1) }) as unknown as Electron.UtilityProcess;
    });
    try {
      const listed = await cursorAdapter.list({ homeDir: sandbox, cindyUserDataDir: null });
      expect(listed.sessions).toEqual([]);
      expect(listed.unreadableCount).toBe(2);
      expect(decoder).toHaveBeenCalledTimes(1);
    } finally {
      decoder.mockRestore();
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it('leaves out Cursor sessions whose project could not be checked in time instead of listing them as dialogues', async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), 'cursor-import-'));
    const line = JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: 'fixture' }] } });
    for (const name of ['Z-repo', 'empty-window']) {
      const dir = path.join(sandbox, '.cursor', 'projects', name, 'agent-transcripts');
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, name + '.jsonl'), line);
    }
    const decoder = mockProjectDecoder(() => 'never-reached');
    try {
      const listed = await cursorAdapter.list({ homeDir: sandbox, cindyUserDataDir: null, probeDeadline: performance.now() - 1 });
      expect(listed.sessions.map(s => [s.sourceSessionId, s.dialogue])).toEqual([['empty-window', true]]);
      expect(listed.unreadableCount).toBe(1);
      expect(decoder).not.toHaveBeenCalled();
    } finally {
      decoder.mockRestore();
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it('WorkBuddy titles come from the source title or the user query, never the injected context', async () => {
    const dir = '.workbuddy/projects/-work-wb-titles';
    const injected = '<system-reminder data-role="user-context">\n<user_info>\nOS Version: darwin 25.1\n</user_info>\n</system-reminder>';
    const user = (n: number, text: string | string[]) => ({
      type: 'message', role: 'user', sessionId: `t${n}`, cwd: project(), timestamp: 1000 + n,
      content: (Array.isArray(text) ? text : [text]).map((t) => ({ type: 'input_text', text: t })),
    });
    await put(`${dir}/t1.jsonl`, [user(1, `${injected}\n<user_query>整理本周周报</user_query>`)]);
    await put(`${dir}/t2.jsonl`, [user(2, [injected, '<user_query>\n比较云服务器价格\n</user_query>'])]);
    await put(`${dir}/t3.jsonl`, [
      user(3, `${injected}<user_query>写一封请假邮件</user_query>`),
      { type: 'topic', topic: '2026-11-22-23-52-07' },
      { type: 'ai-title', aiTitle: '请假邮件草稿' },
    ]);
    await put(`${dir}/t4.jsonl`, [user(4, `${injected}<user_query>导出发票</user_query>`), { type: 'topic', topic: '2026-11-22-23-52-07' }]);
    const listed = await workbuddyAdapter.list({ homeDir: home, cindyUserDataDir: null });
    const mine = listed.sessions.filter((s) => s.locator.includes('wb-titles'));
    expect(Object.fromEntries(mine.map((s) => [s.sourceSessionId, s.title]))).toEqual({
      t1: '整理本周周报',
      t2: '比较云服务器价格',
      t3: '请假邮件草稿',
      t4: '导出发票',
    });
    const read: NormalizedMessage[] = [];
    for await (const m of workbuddyAdapter.read(mine.find((s) => s.sourceSessionId === 't1')!, { cindySessionId: 'x' })) read.push(m);
    expect(brief(read)).toEqual(['user:整理本周周报']);
  });

  it('repairs stored titles of earlier imports from their first user message', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, status TEXT NOT NULL DEFAULT 'active', updated_at INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE session_imports (session_id TEXT PRIMARY KEY, source TEXT NOT NULL);
      CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL);
    `);
    const raw = '<system-reminder data-role="user-context">\n<user_info>\nOS Version: darwin\n</user_info>\n</system-reminder>\n<user_query>整理本周周报</user_query>';
    const broken = raw.replace(/\s+/g, ' ').slice(0, 120);
    const addSession = (id: string, title: string, source: string | null, firstUser: unknown) => {
      db.prepare('INSERT INTO sessions (id, title, updated_at) VALUES (?, ?, 5)').run(id, title);
      if (source) db.prepare('INSERT INTO session_imports VALUES (?, ?)').run(id, source);
      db.prepare("INSERT INTO messages VALUES (?, ?, 'user', ?, 1)").run(`${id}-m`, id, JSON.stringify(firstUser));
    };
    addSession('wb-1', broken, 'workbuddy', raw);
    addSession('wb-2', broken, 'workbuddy', { text: raw, images: [], files: [] });
    addSession('wb-3', '2026-11-22-23-52-07', 'workbuddy', '<user_query>导出发票</user_query>');
    addSession('wb-4', '用户改过的名字', 'workbuddy', raw);
    addSession('native-1', broken, null, raw);
    addSession('shared-1', broken, 'shared', raw);
    addSession('wb-5', broken, 'workbuddy', raw.replace(/<user_query>[\s\S]*$/, ''));

    expect(repairImportedSessionTitles(db)).toBe(3);
    const titles = Object.fromEntries((db.prepare('SELECT id, title, updated_at AS u FROM sessions').all() as Array<{ id: string; title: string; u: number }>)
      .map((r) => [r.id, `${r.title}@${r.u}`]));
    expect(titles).toEqual({
      'wb-1': '整理本周周报@5',
      'wb-2': '整理本周周报@5',
      'wb-3': '导出发票@5',
      'wb-4': '用户改过的名字@5',
      'native-1': `${broken}@5`,
      'shared-1': `${broken}@5`,
      'wb-5': `${broken}@5`,
    });
    expect(repairImportedSessionTitles(db)).toBe(0);
    db.close();
  });

  it('Claude Code filters claude -p and daemon sessions as internal without hiding interactive or Cindy sessions', async () => {
    const claudeDir = path.join(home, '.claude-test');
    const prev = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    const id = (n: number) => `019dcd5a-6e54-7960-95e0-${String(n).padStart(12, '0')}`;
    const putClaude = (n: number, lines: unknown[]) =>
      put(path.join('.claude-test', 'projects', '-work-my-app', `${id(n)}.jsonl`), lines);
    try {
      await putClaude(1, [
        { type: 'user', entrypoint: 'cli', cwd: project(), sessionId: id(1), timestamp: '2026-11-26T10:00:00Z', message: { role: 'user', content: '[系统设计] interactive task' } },
        { type: 'assistant', entrypoint: 'cli', cwd: project(), sessionId: id(1), timestamp: '2026-11-26T10:00:01Z', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
      ]);
      await putClaude(2, [
        { type: 'user', cwd: project(), sessionId: id(2), timestamp: '2026-11-26T10:00:00Z', message: { role: 'user', content: 'legacy claude task' } },
      ]);
      await putClaude(3, [
        { type: 'user', entrypoint: 'sdk-cli', cwd: project(), sessionId: id(3), timestamp: '2026-11-26T10:00:00Z', message: { role: 'user', content: 'claude -p quick check' } },
      ]);
      await putClaude(4, [
        { type: 'user', entrypoint: 'sdk-py', cwd: project(), sessionId: id(4), timestamp: '2026-11-26T10:00:00Z', message: { role: 'user', content: 'python headless' } },
      ]);
      await putClaude(5, [
        { type: 'user', sessionKind: 'daemon-worker', cwd: project(), sessionId: id(5), timestamp: '2026-11-26T10:00:00Z', message: { role: 'user', content: 'daemon worker' } },
      ]);
      await putClaude(6, [
        { type: 'user', entrypoint: 'sdk-ts', cwd: project(), sessionId: id(6), timestamp: '2026-11-26T10:00:00Z', message: { role: 'user', content: '[消息来源]\nfrom cindy\n\nactual prompt' } },
      ]);

      const listed = await claudeAdapter.list({ homeDir: home, cindyUserDataDir: null });
      const byId = new Map(listed.sessions.map((s) => [s.sourceSessionId, s]));
      expect(listed.internalCount).toBe(3);
      expect([...byId.keys()].sort()).toEqual([id(1), id(2), id(6)].sort());
      expect(byId.get(id(1))?.ranByCindy).toBeUndefined();
      expect(byId.get(id(2))?.ranByCindy).toBeUndefined();
      expect(byId.get(id(6))?.ranByCindy).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prev;
    }
  });

  it('Claude Code skips compact summaries and meta entries instead of importing them as user messages', async () => {
    const claudeDir = path.join(home, '.claude-meta-test');
    const prev = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    const sessionId = '019dcd5a-6e54-7960-95e0-000000000777';
    const common = { entrypoint: 'cli', cwd: project(), sessionId };
    try {
      await put(path.join('.claude-meta-test', 'projects', '-work-meta', `${sessionId}.jsonl`), [
        { ...common, type: 'user', timestamp: '2026-11-26T10:00:00Z', message: { role: 'user', content: 'fix the login bug' } },
        { ...common, type: 'assistant', timestamp: '2026-11-26T10:00:01Z', message: { role: 'assistant', content: [{ type: 'text', text: 'on it' }] } },
        {
          ...common, type: 'user', isCompactSummary: true, isVisibleInTranscriptOnly: true, timestamp: '2026-11-26T10:00:02Z',
          message: { role: 'user', content: 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.' },
        },
        {
          ...common, type: 'user', isMeta: true, timestamp: '2026-11-26T10:00:03Z',
          message: { role: 'user', content: 'Another Claude session sent a message:\n<agent-message from="subagent">\n[Subagent hand-back] internal report\n</agent-message>' },
        },
        { ...common, type: 'user', timestamp: '2026-11-26T10:00:04Z', message: { role: 'user', content: 'add a regression test' } },
        { ...common, type: 'assistant', timestamp: '2026-11-26T10:00:05Z', message: { role: 'assistant', content: [{ type: 'text', text: 'added' }] } },
      ]);
      const listed = await claudeAdapter.list({ homeDir: home, cindyUserDataDir: null });
      const session = listed.sessions.find((s) => s.sourceSessionId === sessionId);
      expect(session?.title).toBe('fix the login bug');
      const read: NormalizedMessage[] = [];
      for await (const m of claudeAdapter.read(session!, { cindySessionId: 'x' })) read.push(m);
      expect(brief(read)).toEqual([
        'user:fix the login bug',
        'assistant:on it',
        'user:add a regression test',
        'assistant:added',
      ]);
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prev;
    }
  });

  it('detects Cindy self-import signals across tool calls, Orca Worker prompts, Pi, and DB history', async () => {
    expect(isCindyToolName('mcp__cindy_orca__send_to_worker')).toBe(true);
    expect(isCindyToolName('mcp_cindy_memory_call_tool')).toBe(true);
    expect(isCindyToolName('mcp__github__create_issue')).toBe(false);
    expect(hasCindyToolCall([{ type: 'tool_use', name: 'mcp__cindy_helper__call_tool', input: {} }])).toBe(true);
    expect(hasCindyInjection('[系统]\nCindy context')).toBe(true);
    expect(hasCindyInjection('[From Orca Worker developer (worker_id: w1)]\nfinished')).toBe(true);
    expect(hasCindyInjection('# Maker Memory\n\nYou have a persistent, file-based memory system')).toBe(true);
    expect(hasCindyInjection('[输入说明] 系统追加的环境说明，不是用户消息，不要回应或复述。\n\n帮我查下天气')).toBe(true);
    expect(stripCindyInjection('[输入说明] 系统追加的环境说明，不是用户消息，不要回应或复述。\n\n帮我查下天气')).toBe('帮我查下天气');

    await put('.pi/agent/sessions/p1.jsonl', [
      { type: 'session', id: 'pi-cindy-1', cwd: project(), timestamp: '2026-12-01T10:00:00Z' },
      { type: 'message', timestamp: '2026-12-01T10:00:01Z', message: { role: 'user', content: '[From Orca Worker qa]\nverify build' } },
      { type: 'message', timestamp: '2026-12-01T10:00:02Z', message: { role: 'assistant', content: 'verified' } },
    ]);
    const piListed = await piAdapter.list({ homeDir: home, cindyUserDataDir: null });
    expect(piListed.sessions.find((s) => s.sourceSessionId === 'pi-cindy-1')?.ranByCindy).toBe(true);

    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, agent_kind TEXT, sdk_session_id TEXT, status TEXT NOT NULL DEFAULT 'active');
      CREATE TABLE session_imports (session_id TEXT PRIMARY KEY, source TEXT NOT NULL, source_session_id TEXT NOT NULL);
      CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, agent_kind TEXT, agent_meta TEXT);
    `);
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run('s-switched', 'codex', 'codex-cur-1', 'active');
    db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?)').run('m1', 's-switched', 'cc', JSON.stringify({ sdkSessionId: 'claude-old-1' }));
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run('s-deleted-native', 'claude-code', 'claude-del-native', 'deleted');
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run('s-deleted-share', 'codex', 'rebuilt', 'deleted');
    db.prepare('INSERT INTO session_imports VALUES (?, ?, ?)').run('s-deleted-share', 'shared', 'codex:original');
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run('s-deleted-import', 'claude-code', 'claude-del-imp', 'deleted');
    db.prepare('INSERT INTO session_imports VALUES (?, ?, ?)').run('s-deleted-import', 'claude', 'claude-del-imp');
    try {
      const cache: HistoricalSdkCacheState = { scopeKey: 'test', dbEpoch: 1, lastRowid: 0, bySession: new Map() };
      const existing = await readExistingKeysFromDb(
        { query: async <T>(sql: string, params: unknown[] = []) => db.prepare(sql).all(...params) as T[] },
        cache,
      );
      expect(existing.imported.has('codex:codex-cur-1')).toBe(true);
      expect(existing.imported.has('claude:claude-old-1')).toBe(true);
      expect(existing.nativeDeleted.has('claude:claude-del-native')).toBe(true);
      expect(existing.nativeDeleted.has('codex:rebuilt')).toBe(true);
      expect(existing.imported.has('claude:claude-del-imp')).toBe(false);
      expect(existing.nativeDeleted.has('claude:claude-del-imp')).toBe(false);
      expect(sdkKeysFor('acp', 'agy-conv-1')).toEqual(['antigravity:agy-conv-1', 'deepseek:agy-conv-1']);
    } finally {
      db.close();
    }
  });

  it('Antigravity reads transcripts and continues them in the matching plugin engine', async () => {
    const agyRoot = path.join(home, 'agy-home');
    const prev = process.env.ANTIGRAVITY_HOME;
    process.env.ANTIGRAVITY_HOME = agyRoot;
    try {
      await put('agy-home/brain/conv-1/.system_generated/logs/transcript.jsonl', [
        { type: 'USER_INPUT', timestamp: '2026-12-01T10:00:00Z', content: '<USER_REQUEST>refactor auth flow</USER_REQUEST>' },
        { type: 'PLANNER_RESPONSE', timestamp: '2026-12-01T10:00:01Z', thinking: 'check files', response: 'Starting refactor', tool_calls: [{ id: 'tc1', name: 'read_file', args: { Path: 'auth.ts' } }] },
        { type: 'GENERIC', timestamp: '2026-12-01T10:00:02Z', content: 'export function login() {}' },
      ]);
      const db = new Database(path.join(agyRoot, 'conversation_summaries.db'));
      db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, nesting_depth INTEGER, parent_conversation_id TEXT, created_at INTEGER, updated_at INTEGER)');
      db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?)').run('conv-1', 'Refactor Auth Flow', JSON.stringify([`file://${project()}`]), 0, null, 1700000000000, 1700000005000);
      db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?)').run('conv-sub', 'Subagent run', JSON.stringify([`file://${project()}`]), 1, 'conv-1', 1700000001000, 1700000002000);
      db.close();

      const engine = { ghostId: 'cindy-antigravity-acp', harnessId: 'agy', providerId: 'acp-plugin:cindy-antigravity-acp:agy', name: 'Antigravity' };
      expect(antigravityAdapter.preferredPluginEngine!(engine)).toBe(true);
      expect(antigravityAdapter.preferredPluginEngine!({ ghostId: 'other', harnessId: 'x', providerId: 'acp-plugin:other:x', name: 'Other' })).toBe(false);
      const { listed, messages } = await readAll(antigravityAdapter);
      expect(listed.internalCount).toBe(1);
      expect(listed.sessions.map((s) => [s.sourceSessionId, s.title, path.resolve(s.cwd!)])).toEqual([['conv-1', 'Refactor Auth Flow', project()]]);
      expect(brief(messages['conv-1']!)).toEqual([
        'user:refactor auth flow',
        'thinking:{"text":"check files","durationMs":0,"isRedacted":false}',
        'assistant:Starting refactor',
        'tool_use:{"toolUseId":"tc1","toolName":"read_file","input":{"Path":"auth.ts"}}',
        'tool_result:export function login() {}',
      ]);
    } finally {
      if (prev === undefined) delete process.env.ANTIGRAVITY_HOME;
      else process.env.ANTIGRAVITY_HOME = prev;
    }
  });

  it('Copilot CLI, Cline family, Goose, Amp (ignoring secrets.json), and CodeBuddy list and read messages', async () => {
    const prevCopilot = process.env.COPILOT_HOME;
    const prevGoose = process.env.GOOSE_SESSION_DIR;
    const prevAmp = process.env.AMP_DATA_DIR;
    process.env.COPILOT_HOME = path.join(home, '.copilot-test');
    process.env.GOOSE_SESSION_DIR = path.join(home, 'goose-sessions');
    process.env.AMP_DATA_DIR = path.join(home, 'amp-data');
    try {
      await put('.copilot-test/session-state/cp-1/workspace.yaml', `cwd: ${project()}\nsummary: Fix CI pipeline\n`);
      await put('.copilot-test/session-state/cp-1/events.jsonl', [
        { type: 'user.message', timestamp: '2026-12-01T10:00:00Z', data: { content: 'fix ci' } },
        { type: 'assistant.message', timestamp: '2026-12-01T10:00:01Z', data: { content: 'updated workflow' } },
      ]);
      const cp = await readAll(copilotAdapter);
      expect(cp.listed.sessions.map((s) => [s.title, path.resolve(s.cwd!)])).toEqual([['Fix CI pipeline', project()]]);
      expect(brief(Object.values(cp.messages)[0]!)).toEqual(['user:fix ci', 'assistant:updated workflow']);

      await put('.cline/data/tasks/task-1/task_metadata.json', JSON.stringify({ cwd: project(), task: 'Add unit tests' }));
      await put('.cline/data/tasks/task-1/api_conversation_history.json', JSON.stringify([
        { role: 'user', content: [{ type: 'text', text: 'add tests' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'added' }] },
      ]));
      const cline = await readAll(clineAdapter);
      expect(cline.listed.sessions.map((s) => s.sourceSessionId)).toContain('task-1');
      expect(brief(cline.messages['task-1']!)).toEqual(['user:add tests', 'assistant:added']);
      expect(roocodeAdapter.id).toBe('roocode');
      expect(kilocodeAdapter.id).toBe('kilocode');

      await mkdir(path.join(home, 'goose-sessions'), { recursive: true });
      const gdb = new Database(path.join(home, 'goose-sessions', 'sessions.db'));
      gdb.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, description TEXT, working_dir TEXT, created_at TEXT, updated_at TEXT); CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content_json TEXT, created_timestamp INTEGER);');
      gdb.prepare('INSERT INTO sessions VALUES (?,?,?,?,?)').run('g-db-1', 'Migrate DB', project(), '2026-12-01T10:00:00Z', '2026-12-01T10:01:00Z');
      gdb.prepare('INSERT INTO messages VALUES (?,?,?,?,?)').run(1, 'g-db-1', 'user', JSON.stringify([{ type: 'text', text: 'migrate schema' }]), 1700000001);
      gdb.prepare('INSERT INTO messages VALUES (?,?,?,?,?)').run(2, 'g-db-1', 'assistant', JSON.stringify([{ type: 'text', text: 'schema migrated' }]), 1700000002);
      gdb.close();
      await put('goose-sessions/legacy-1.jsonl', [
        { description: 'Legacy goose', working_dir: project() },
        { role: 'user', created: 1700000010, content: [{ type: 'text', text: 'legacy ask' }] },
        { role: 'assistant', created: 1700000011, content: [{ type: 'text', text: 'legacy reply' }] },
      ]);
      const goose = await readAll(gooseAdapter);
      expect(goose.listed.sessions.map((s) => s.sourceSessionId).sort()).toEqual(['g-db-1', 'legacy-1']);
      expect(brief(goose.messages['g-db-1']!)).toEqual(['user:migrate schema', 'assistant:schema migrated']);
      expect(brief(goose.messages['legacy-1']!)).toEqual(['user:legacy ask', 'assistant:legacy reply']);

      await put('amp-data/secrets.json', JSON.stringify({ apiKey: 'amp_secret_never_read' }));
      await put('amp-data/threads/T-1.json', JSON.stringify({
        id: 'T-1',
        title: 'Clean cache layer',
        created: 1700000000000,
        env: { initial: { trees: [{ uri: `file://${project()}` }] } },
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'clean cache' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'done cleaning' }] },
        ],
      }));
      const amp = await readAll(ampAdapter);
      expect(amp.listed.sessions.map((s) => [s.sourceSessionId, s.title, path.resolve(s.cwd!)])).toEqual([['T-1', 'Clean cache layer', project()]]);
      expect(brief(amp.messages['T-1']!)).toEqual(['user:clean cache', 'assistant:done cleaning']);

      await put('.codebuddy/projects/-work-cb/cb-1.jsonl', [
        { type: 'message', role: 'user', sessionId: 'cb-1', cwd: project(), timestamp: 1000, content: [{ type: 'input_text', text: 'hello codebuddy' }] },
      ]);
      const wb = await workbuddyAdapter.list({ homeDir: home, cindyUserDataDir: null });
      expect(wb.sessions.some((s) => s.sourceSessionId === 'cb-1')).toBe(true);
    } finally {
      if (prevCopilot === undefined) delete process.env.COPILOT_HOME; else process.env.COPILOT_HOME = prevCopilot;
      if (prevGoose === undefined) delete process.env.GOOSE_SESSION_DIR; else process.env.GOOSE_SESSION_DIR = prevGoose;
      if (prevAmp === undefined) delete process.env.AMP_DATA_DIR; else process.env.AMP_DATA_DIR = prevAmp;
    }
  });

  it('T3 Code, Orca, and Paseo extract underlyingNativeKey and mergeScannedSessions deduplicates without double listing', async () => {
    const prevT3 = process.env.T3CODE_HOME;
    const prevOrca = process.env.ORCA_DATA_DIR;
    const prevPaseo = process.env.PASEO_HOME;
    process.env.T3CODE_HOME = path.join(home, 't3-home');
    process.env.ORCA_DATA_DIR = path.join(home, 'orca-home');
    process.env.PASEO_HOME = path.join(home, 'paseo-home');
    try {
      await mkdir(path.join(home, 't3-home', 'userdata'), { recursive: true });
      const t3db = new Database(path.join(home, 't3-home', 'userdata', 'statev2.sqlite'));
      t3db.exec(`
        CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT);
        CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, default_provider TEXT, active_provider_thread_id TEXT, created_at TEXT, updated_at TEXT, archived_at TEXT, deleted_at TEXT);
        CREATE TABLE provider_session_runtime (thread_id TEXT PRIMARY KEY, provider_name TEXT, resume_cursor_json TEXT, updated_at TEXT);
        CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT PRIMARY KEY, thread_id TEXT, turn_id TEXT, type TEXT, payload_json TEXT, updated_at TEXT, ordinal INTEGER);
      `);
      t3db.prepare('INSERT INTO projection_projects VALUES (?,?,?)').run('p1', 'my-app', project());
      t3db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?,?,?,?,?,?,?,?,?)').run('th-native', 'p1', 'Clean T3 Title', 'claudeAgent', '', '2026-12-01T10:00:00Z', '2026-12-01T10:05:00Z', null, null);
      t3db.prepare('INSERT INTO provider_session_runtime VALUES (?,?,?,?)').run('th-native', 'claudeAgent', JSON.stringify({ resume: 'claude-u1' }), '2026-12-01T10:05:00Z');
      t3db.prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?,?,?,?,?,?,?)').run('i1', 'th-native', 't1', 'user_message', JSON.stringify({ text: 'review diff' }), '2026-12-01T10:00:01Z', 1);
      t3db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?,?,?,?,?,?,?,?,?)').run('th-unique', 'p1', 'T3 Exclusive Thread', 'codex', '', '2026-12-01T10:00:00Z', '2026-12-01T10:06:00Z', null, null);
      t3db.prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?,?,?,?,?,?,?)').run('i2', 'th-unique', 't2', 'user_message', JSON.stringify({ text: 't3 only prompt' }), '2026-12-01T10:00:02Z', 1);
      t3db.prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?,?,?,?,?,?,?)').run('i3', 'th-unique', 't2', 'assistant_message', JSON.stringify({ text: 't3 only reply' }), '2026-12-01T10:00:03Z', 2);
      t3db.close();

      const t3 = await readAll(t3Adapter);
      expect(t3.listed.sessions.find((s) => s.sourceSessionId === 'th-native')?.underlyingNativeKey).toBe('claude:claude-u1');
      expect(brief(t3.messages['th-unique']!)).toEqual(['user:t3 only prompt', 'assistant:t3 only reply']);

      await mkdir(path.join(home, 'orca-home'), { recursive: true });
      const odb = new Database(path.join(home, 'orca-home', 'agent-session-journal.db'));
      odb.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, cwd TEXT, provider TEXT, provider_session_id TEXT, updated_at INTEGER); CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, created_at INTEGER);');
      odb.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?)').run('orca-1', 'Orca Exclusive', project(), 'codex', 'codex-missing', 1700000001000);
      odb.prepare('INSERT INTO messages VALUES (?,?,?,?,?)').run(1, 'orca-1', 'user', 'run checks', 1700000001000);
      odb.close();
      const orca = await readAll(orcaAdapter);
      expect(orca.listed.sessions[0]?.underlyingNativeKey).toBe('codex:codex-missing');
      expect(brief(orca.messages['orca-1']!)).toEqual(['user:run checks']);

      await put('paseo-home/agents/a1.json', JSON.stringify({
        id: 'paseo-1',
        title: 'Paseo Thread',
        cwd: project(),
        provider: 'claude',
        providerSessionId: 'claude-u1',
        updatedAt: 1700000002000,
        messages: [{ role: 'user', content: 'hello paseo' }],
      }));
      const paseo = await readAll(paseoAdapter);
      expect(paseo.listed.sessions[0]?.underlyingNativeKey).toBe('claude:claude-u1');

      const nativeSession: SourceSession = {
        source: 'claude',
        sourceSessionId: 'claude-u1',
        title: '2026-12-01-10-00-00',
        cwd: project(),
        createdAt: 1000,
        updatedAt: 2000,
        archived: false,
        sizeBytes: 100,
        locator: 'claude-u1.jsonl',
      };
      const env = { ...defaultClassifyEnv({ appDataDir: null, dialogueRoots: [] }), homeDir: home };
      const wrappers = [
        { adapter: { id: 't3', label: 'T3 Code' }, result: t3.listed, error: null },
        { adapter: { id: 'paseo', label: 'Paseo' }, result: paseo.listed, error: null },
      ] as const;
      const mergeOptions = { env };
      const merged = mergeScannedSessions({
        ...mergeOptions,
        settled: [
          { adapter: { id: 'claude', label: 'Claude Code' }, result: { sessions: [nativeSession], internalCount: 0 }, error: null },
          ...wrappers,
        ],
        existing: { imported: new Set(), nativeDeleted: new Set() },
      });
      const keys = merged.result.candidates.map((c) => c.key).sort();
      expect(keys).toEqual(['claude:claude-u1', 't3:th-unique']);
      expect(merged.result.candidates.find((c) => c.key === 'claude:claude-u1')?.title).toBe('Clean T3 Title');
      const withoutNative = mergeScannedSessions({
        ...mergeOptions, settled: [...wrappers], existing: { imported: new Set(), nativeDeleted: new Set() },
      });
      expect(withoutNative.result.candidates.map((item) => item.key).sort()).toEqual(['t3:th-native', 't3:th-unique']);
      expect(withoutNative.sessions.has('paseo:paseo-1')).toBe(false);
      const alreadyImported = mergeScannedSessions({
        ...mergeOptions, settled: [...wrappers], existing: { imported: new Set(['paseo:paseo-1']), nativeDeleted: new Set() },
      });
      expect(alreadyImported.result.candidates.map((item) => item.key)).toEqual(['t3:th-unique']);
      expect(alreadyImported.imported).toEqual(new Set(['paseo:paseo-1', 't3:th-native', 'claude:claude-u1']));

      const dialogueRoot = path.join(home, 'Library', 'Application Support', 'CindyGlobal', 'owners', 'other', 'dialogues');
      const dialogueWrapper: SourceSession = {
        source: 't3',
        sourceSessionId: 'th-dialogue',
        title: 'Wrapper dialogue',
        cwd: path.join(dialogueRoot, '2026-12-20', 'chat-9'),
        dialogue: false,
        createdAt: 10,
        updatedAt: 20,
        archived: false,
        sizeBytes: 50,
        locator: 'th-dialogue',
        underlyingNativeKey: 'claude:missing-native',
      };
      const recoveredWrapper = mergeScannedSessions({
        env: defaultClassifyEnv({
          appDataDir: null,
          dialogueRoots: [],
          peerEditionDirs: [path.join(home, 'Library', 'Application Support', 'CindyGlobal')],
        }),
        settled: [{ adapter: { id: 't3', label: 'T3 Code' }, result: { sessions: [dialogueWrapper], internalCount: 0 }, error: null }],
        existing: { imported: new Set(['t3:th-dialogue']), nativeDeleted: new Set() },
      });
      expect(recoveredWrapper.sessions.get('t3:th-dialogue')?.dialogue).toBe(true);

      const customRoot = path.join(home, 'CustomDialogues');
      const customManaged: SourceSession = {
        source: 'pi',
        sourceSessionId: 'pi-custom-dialogue',
        title: 'Custom root dialogue',
        cwd: path.join(customRoot, '2026-12-20', 'chat-1'),
        dialogue: false,
        createdAt: 10,
        updatedAt: 20,
        archived: false,
        sizeBytes: 50,
        locator: 'pi-custom-dialogue',
      };
      const customProject: SourceSession = {
        source: 'pi',
        sourceSessionId: 'pi-custom-project',
        title: 'Ordinary project',
        cwd: path.join(customRoot, 'my-repo'),
        dialogue: false,
        createdAt: 10,
        updatedAt: 20,
        archived: false,
        sizeBytes: 50,
        locator: 'pi-custom-project',
      };
      const customMerged = mergeScannedSessions({
        env: defaultClassifyEnv({ appDataDir: null, dialogueRoots: [customRoot] }),
        settled: [{ adapter: { id: 'pi', label: 'Pi' }, result: { sessions: [customManaged, customProject], internalCount: 0 }, error: null }],
        existing: { imported: new Set(), nativeDeleted: new Set() },
      });
      expect(customMerged.sessions.get('pi:pi-custom-dialogue')?.dialogue).toBe(true);
      expect(customMerged.sessions.get('pi:pi-custom-project')?.dialogue).toBe(false);

      const worktreeRoot = path.join(home, 'repo', '.worktrees', 'feature', 'dialogues', 'user');
      const worktreeManaged: SourceSession = {
        source: 'pi',
        sourceSessionId: 'pi-worktree-dialogue',
        title: 'Worktree root dialogue',
        cwd: path.join(worktreeRoot, '2026-12-20', 'chat-2'),
        dialogue: false,
        createdAt: 10,
        updatedAt: 20,
        archived: false,
        sizeBytes: 50,
        locator: 'pi-worktree-dialogue',
      };
      const worktreeProject: SourceSession = {
        source: 'pi',
        sourceSessionId: 'pi-worktree-project',
        title: 'Worktree ordinary project',
        cwd: path.join(worktreeRoot, 'my-project'),
        dialogue: false,
        createdAt: 10,
        updatedAt: 20,
        archived: false,
        sizeBytes: 50,
        locator: 'pi-worktree-project',
      };
      const worktreeMerged = mergeScannedSessions({
        env: defaultClassifyEnv({ appDataDir: null, dialogueRoots: [worktreeRoot] }),
        settled: [{ adapter: { id: 'pi', label: 'Pi' }, result: { sessions: [worktreeManaged, worktreeProject], internalCount: 0 }, error: null }],
        existing: { imported: new Set(), nativeDeleted: new Set() },
      });
      expect(worktreeMerged.sessions.get('pi:pi-worktree-dialogue')?.dialogue).toBe(true);
      expect(worktreeMerged.sessions.get('pi:pi-worktree-project')?.dialogue).toBe(false);
    } finally {
      if (prevT3 === undefined) delete process.env.T3CODE_HOME; else process.env.T3CODE_HOME = prevT3;
      if (prevOrca === undefined) delete process.env.ORCA_DATA_DIR; else process.env.ORCA_DATA_DIR = prevOrca;
      if (prevPaseo === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = prevPaseo;
    }
  });
});

const appSupport = () => path.join(home, 'Library', 'Application Support');
const ownUserData = () => path.join(appSupport(), 'Cindy');
const peerUserData = () => path.join(appSupport(), 'CindyGlobal');
const injected = (request: string) => `[输入说明] 系统追加的环境说明，不是用户消息，不要回应或复述。\n\n${request}`;
const scanContext = () => ({
  homeDir: home,
  cindyUserDataDir: ownUserData(),
  peerEditionUserDataDirs: peerEditionUserDataDirs(ownUserData()),
});
const piTask = (id: string, cwd: string, request: string) => [
  { type: 'session', version: 3, id, cwd, timestamp: '2026-12-01T10:00:00Z' },
  { type: 'message', id: 'u', parentId: null, timestamp: '2026-12-01T10:00:01Z', message: { role: 'user', content: request } },
  { type: 'message', id: 'a', parentId: 'u', timestamp: '2026-12-01T10:00:02Z', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
];

describe('tasks run by the other Cindy edition on this computer', () => {
  it('resolves the sibling edition profiles and never the running one', () => {
    expect(peerEditionUserDataDirs(ownUserData())).toEqual([peerUserData()]);
    expect(peerEditionUserDataDirs(peerUserData())).toEqual([ownUserData()]);
    expect(peerEditionUserDataDirs(path.join(appSupport(), 'CindyDev'))).toEqual([peerUserData(), ownUserData()]);
    expect(peerEditionUserDataDirs(path.join(home, 'CindyHost', 'cn'))).toEqual([path.join(home, 'CindyHost', 'global')]);
    expect(peerEditionUserDataDirs(null)).toEqual([]);
  });

  it('offers Pi tasks and dialogues from the other edition while its internal workspaces stay hidden', async () => {
    const dialogueDir = path.join(peerUserData(), 'owners', 'u1', 'dialogues', '2026-12', 'chat-1');
    const peerSessions = 'Library/Application Support/CindyGlobal/pi-agent-home/sessions';
    await put(`${peerSessions}/project.jsonl`, piTask('peer-project', project(), injected('ship the release')));
    await put(`${peerSessions}/dialogue.jsonl`, piTask('peer-dialogue', dialogueDir, injected('plan my week')));
    await put('Library/Application Support/Cindy/pi-agent-home/sessions/imported/local-copy.jsonl', piTask('local-copy', dialogueDir, injected('local copy')));
    await put(`${peerSessions}/bot.jsonl`, piTask('peer-bot', path.join(peerUserData(), 'owners', 'u1', 'bots', 'bot-1'), injected('heartbeat')));

    const listed = await piAdapter.list(scanContext());
    const peer = listed.sessions.filter((s) => s.peerEdition);
    const localCopy = listed.sessions.find((s) => s.sourceSessionId === 'local-copy')!;
    expect(localCopy.ranByCindy).toBe(true);
    expect(peer.map((s) => s.sourceSessionId).sort()).toEqual(['peer-bot', 'peer-dialogue', 'peer-project']);
    expect(peer.every((s) => s.ranByCindy === undefined)).toBe(true);
    const task = peer.find((s) => s.sourceSessionId === 'peer-project')!;
    expect(task.title).toBe('ship the release');
    const messages: NormalizedMessage[] = [];
    for await (const message of piAdapter.read(task, { cindySessionId: 'x' })) messages.push(message);
    expect(brief(messages)).toEqual(['user:ship the release', 'assistant:done']);

    const claudeTask = (sourceSessionId: string, cwd: string): SourceSession => ({
      source: 'claude', sourceSessionId, title: 'Claude task', cwd, createdAt: 1000, updatedAt: 2000,
      archived: false, sizeBytes: 100, locator: `${sourceSessionId}.jsonl`, ranByCindy: true,
    });
    const env = {
      ...defaultClassifyEnv({
        appDataDir: appSupport(),
        dialogueRoots: [path.join(ownUserData(), 'owners', 'u1', 'dialogues')],
        peerEditionDirs: scanContext().peerEditionUserDataDirs,
      }),
      homeDir: home,
      tempRoots: [],
    };
    const merged = mergeScannedSessions({
      settled: [
        { adapter: { id: 'pi', label: 'Pi' }, result: { sessions: [...peer, localCopy], internalCount: 0 }, error: null },
        { adapter: { id: 'claude', label: 'Claude Code' }, result: {
          sessions: [
            claudeTask('cc-peer-dialogue', path.join(peerUserData(), 'dialogues', 'chat-2')),
            claudeTask('cc-unattributed', project()),
          ],
          internalCount: 0,
        }, error: null },
      ],
      existing: { imported: new Set(), nativeDeleted: new Set() },
      env,
    });
    const candidates = new Map(merged.result.candidates.map((c) => [c.key, c]));
    expect(candidates.get('pi:peer-project')).toMatchObject({ hidden: null, dialogue: false });
    expect(candidates.get('pi:peer-dialogue')).toMatchObject({ hidden: null, dialogue: true, groupKey: 'dialogue' });
    expect(candidates.get('pi:local-copy')).toMatchObject({ hidden: 'cindy', dialogue: true });
    expect(merged.sessions.get('pi:peer-dialogue')?.dialogue).toBe(true);
    expect(candidates.get('pi:peer-bot')?.hidden).toBe('cindy');
    expect(candidates.get('claude:cc-peer-dialogue')).toMatchObject({ hidden: null, dialogue: true });
    expect(candidates.get('claude:cc-unattributed')?.hidden).toBe('cindy');
    expect(merged.result.hiddenCounts.cindy).toBe(3);
  });

  it.each(['\n', '\r\n'])('keeps handwritten Pi Markdown across editions and native reopen with %j line endings', async (newline) => {
    const heading = '# AGENTS.md instructions';
    const markdown = [heading, '', '项目笔记：保留原文。'].join(newline);
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const entry = (id: string, parentId: string, role: string, content: unknown) => ({
      type: 'message', id, parentId, timestamp: '2026-12-01T10:00:03Z', message: { role, content },
    });
    const source = await put('Library/Application Support/CindyGlobal/pi-agent-home/sessions/notes.jsonl', [
      ...piTask('peer-notes', project(), '第一段'),
      entry('heading', 'a', 'user', heading),
      entry('context', 'heading', 'user', heading + ' for C:\\project\n\n<INSTRUCTIONS>context</INSTRUCTIONS>'),
      entry('instructions', 'context', 'user', heading + '\n\n<INSTRUCTIONS>context</INSTRUCTIONS>'),
      entry('env', 'instructions', 'user', '<environment_context>context</environment_context>'),
      entry('notes', 'env', 'user', newline === '\n' ? markdown : [{ type: 'text', text: injected(markdown) }]),
      entry('reply', 'notes', 'assistant', [{ type: 'text', text: '已记录' }]),
      entry('photo', 'reply', 'user', [
        { type: 'text', text: '附图\n\n[客户端说明] 测试环境' },
        { type: 'image', mimeType: 'image/png', data: png },
      ]),
      entry('end', 'photo', 'assistant', [{ type: 'text', text: '已收到' }]),
    ]);
    onTestFinished(() => rm(source));
    const original = await readFile(source, 'utf8');
    const listed = await piAdapter.list(scanContext());
    const task = listed.sessions.find((session) => session.peerEdition && session.sourceSessionId === 'peer-notes')!;
    const copy = path.join(home, 'imported-notes.jsonl');
    onTestFinished(() => rm(copy, { force: true }));
    const ctx = { cindySessionId: 'imported-notes', pathFor: () => copy };
    const native = await piAdapter.materialize!(task, ctx);
    expect(native).not.toBeNull();
    expect(await piAdapter.verify!({ sdkSessionId: copy }, task)).toEqual({ ok: true });
    for (const session of [task, { ...task, locator: JSON.stringify({ file: copy }) }]) {
      const messages: NormalizedMessage[] = [];
      for await (const message of piAdapter.read(session, ctx)) messages.push(message);
      expect(brief(messages)).toEqual(['user:第一段', 'assistant:done', 'user:' + markdown, 'assistant:已记录', 'user:附图', 'assistant:已收到']);
      expect(messages[4].images).toEqual([{ mimeType: 'image/png', base64Data: png }]);
    }
    expect((await readFile(copy, 'utf8')).split('\n').slice(1)).toEqual(original.split('\n').slice(1));
    expect(await readFile(source, 'utf8')).toBe(original);
  });

  it('preserves a later session name on a Pi copy imported by the other edition', async () => {
    await put('Library/Application Support/CindyGlobal/pi-agent-home/sessions/imported/named.jsonl', [
      ...piTask('named', project(), 'first request'),
      { type: 'session_info', id: 'info', parentId: 'a', name: 'Custom title' },
    ]);
    const { sessions } = await piAdapter.list(scanContext());
    expect(sessions.find((s) => s.sourceSessionId === 'named')).toMatchObject({
      title: 'Custom title', ranByCindy: true,
    });
  });

  it('keeps the other edition\'s imported Pi copies and nested imported folders', async () => {
    const peerSessions = 'Library/Application Support/CindyGlobal/pi-agent-home/sessions';
    await put('.pi/agent/sessions/external-original.jsonl', piTask('external-original', project(), 'fix the build'));
    await put(`${peerSessions}/imported/peer-import-copy.jsonl`, piTask('peer-import-copy', project(), injected('fix the build')));
    await put(`${peerSessions}/imported/continued-only.jsonl`, piTask('continued-only', project(), injected('continued in the other edition')));
    await put(`${peerSessions}/native-peer-task.jsonl`, piTask('native-peer-task', project(), injected('ship it')));
    await put(`${peerSessions}/proj/imported/nested-peer-task.jsonl`, piTask('nested-peer-task', project(), 'nested task'));
    await put('Library/Application Support/Cindy/pi-agent-home/sessions/imported/own-imported-copy.jsonl', piTask('own-imported-copy', project(), injected('local copy')));
    const ids = ['external-original', 'peer-import-copy', 'continued-only', 'native-peer-task', 'nested-peer-task', 'own-imported-copy'];

    const listed = await piAdapter.list(scanContext());
    const byId = new Map(listed.sessions.map((s) => [s.sourceSessionId, s]));
    expect(byId.get('external-original')).toMatchObject({ cwd: project(), title: 'fix the build' });
    expect(byId.get('external-original')?.ranByCindy).toBeUndefined();
    expect(byId.get('external-original')?.peerEdition).toBeUndefined();
    expect(byId.get('native-peer-task')).toMatchObject({ peerEdition: true, title: 'ship it' });
    expect(byId.get('native-peer-task')?.ranByCindy).toBeUndefined();
    expect(byId.get('nested-peer-task')).toMatchObject({ peerEdition: true, title: 'nested task' });
    expect(byId.get('nested-peer-task')?.ranByCindy).toBeUndefined();
    for (const id of ['peer-import-copy', 'continued-only', 'own-imported-copy']) {
      expect(byId.get(id)).toMatchObject({ ranByCindy: true });
      expect(byId.get(id)?.peerEdition).toBeUndefined();
    }

    const merged = mergeScannedSessions({
      settled: [{ adapter: { id: 'pi', label: 'Pi' }, result: {
        sessions: listed.sessions.filter((s) => ids.includes(s.sourceSessionId)),
        internalCount: 0,
      }, error: null }],
      existing: { imported: new Set(), nativeDeleted: new Set() },
      env: {
        ...defaultClassifyEnv({
          appDataDir: appSupport(),
          dialogueRoots: [path.join(ownUserData(), 'owners', 'u1', 'dialogues')],
          peerEditionDirs: scanContext().peerEditionUserDataDirs,
        }),
        homeDir: home,
        tempRoots: [],
      },
    });
    const candidates = new Map(merged.result.candidates.map((c) => [c.key, c]));
    expect(candidates.get('pi:external-original')?.hidden).toBeNull();
    expect(candidates.get('pi:native-peer-task')?.hidden).toBeNull();
    expect(candidates.get('pi:nested-peer-task')?.hidden).toBeNull();
    expect(candidates.get('pi:peer-import-copy')?.hidden).toBe('cindy');
    expect(candidates.get('pi:continued-only')?.hidden).toBe('cindy');
    expect(candidates.get('pi:own-imported-copy')?.hidden).toBe('cindy');
    expect(merged.result.hiddenCounts.cindy).toBe(3);

    const fromPeer = await piAdapter.list({
      homeDir: home,
      cindyUserDataDir: peerUserData(),
      peerEditionUserDataDirs: peerEditionUserDataDirs(peerUserData()),
    });
    const ownCopyFromPeer = fromPeer.sessions.find((s) => s.sourceSessionId === 'own-imported-copy');
    expect(ownCopyFromPeer).toMatchObject({ ranByCindy: true });
    expect(ownCopyFromPeer?.peerEdition).toBeUndefined();
  });

  it('lists Codex tasks from the other edition and replaces its provider tag on import', async () => {
    const threadId = '019dcd5a-6e54-7960-95e0-0000000000aa';
    const peerHome = path.join(peerUserData(), 'codex-home');
    const ownHome = path.join(ownUserData(), 'codex-home');
    const peerRollout = await put(`Library/Application Support/CindyGlobal/codex-home/sessions/rollout-2026-11-12T10-00-00-${threadId}.jsonl`, [
      { type: 'session_meta', payload: { id: threadId, cwd: project(), source: 'vscode', model_provider: 'cindy_custom_peer' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: injected('fix the login bug') }] } },
    ]);
    const peerDb = new Database(path.join(peerHome, 'state_5.sqlite'));
    peerDb.exec('CREATE TABLE threads (id TEXT, cwd TEXT, thread_source TEXT, source TEXT, title TEXT, rollout_path TEXT, updated_at INTEGER)');
    peerDb.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?,?)').run(threadId, project(), null, 'vscode', injected('fix the login bug'), peerRollout, 1000);
    peerDb.close();
    const ownRollout = await put(`Library/Application Support/Cindy/codex-home/sessions/rollout-2026-11-12T10-00-00-${threadId}.jsonl`, [
      { type: 'session_meta', payload: { id: threadId, cwd: project(), source: 'vscode', model_provider: 'cindy_custom_peer' } },
    ]);
    const ownDb = new Database(path.join(ownHome, 'state_5.sqlite'));
    ownDb.exec('CREATE TABLE threads (id TEXT, rollout_path TEXT, model_provider TEXT)');
    ownDb.prepare('INSERT INTO threads VALUES (?,?,?)').run(threadId, ownRollout, 'cindy_custom_peer');
    const providerTag = () => (ownDb.prepare('SELECT model_provider AS tag FROM threads WHERE id = ?').get(threadId) as { tag: string }).tag;
    const spies = [
      vi.spyOn(codexSessions, 'discoverExternalCodexHomesSync').mockReturnValue([]),
      vi.spyOn(codexSessions, 'getDesktopCodexHome').mockReturnValue(ownHome),
      vi.spyOn(desktopRuntime, 'modelProvider').mockResolvedValue('cindy_gateway'),
    ];
    try {
      const listed = await codexAdapter.list(scanContext());
      const found = listed.sessions.find((s) => s.sourceSessionId === threadId)!;
      expect(found).toMatchObject({ peerEdition: true, cwd: project(), title: 'fix the login bug' });
      expect(found.ranByCindy).toBeUndefined();
      expect(found.conversationOnly).toBe(true);
      const locator = JSON.parse(found.locator) as Record<string, unknown>;
      expect(locator).toMatchObject({ peerEdition: true, home: await realpath(peerHome) });

      const stale = { ...found, conversationOnly: undefined };
      expect(await codexAdapter.materialize!(stale, { cindySessionId: 'x' })).toBeNull();
      expect(providerTag()).toBe('cindy_custom_peer');
      ownDb.exec('DELETE FROM threads');
      const fileOnly = await codexAdapter.list(scanContext());
      expect(fileOnly.sessions.find((s) => s.sourceSessionId === threadId)?.conversationOnly).toBe(true);
      await rm(ownRollout);
      const fresh = (await codexAdapter.list(scanContext())).sessions.find((s) => s.sourceSessionId === threadId)!;
      expect(fresh.conversationOnly).toBeUndefined();
      const place = vi.spyOn(codexSessions, 'importSharedCodexThread').mockImplementation(async () => {
        ownDb.prepare('INSERT INTO threads VALUES (?,?,?)').run(threadId, ownRollout, 'cindy_custom_peer');
        return { rolloutPath: ownRollout, rolloutWritten: true, stateWritten: true, previousState: null, statePresent: true };
      });
      onTestFinished(() => place.mockRestore());
      const sameEdition = { ...fresh, locator: JSON.stringify({ ...locator, peerEdition: undefined }) };
      await codexAdapter.materialize!(sameEdition, { cindySessionId: 'x' });
      expect(providerTag()).toBe('cindy_custom_peer');
      ownDb.exec('DELETE FROM threads');
      await codexAdapter.materialize!(fresh, { cindySessionId: 'x' });
      expect(providerTag()).toBe('cindy_gateway');
    } finally {
      for (const spy of spies) spy.mockRestore();
      ownDb.close();
    }
  });
});

describe('tasks another identity ran in this Cindy edition', () => {
  const profile = () => path.join(home, 'SharedProfile', 'Cindy');
  const profileScan = () => ({ homeDir: home, cindyUserDataDir: profile(), peerEditionUserDataDirs: [] });

  it('keeps their Pi tasks behind the Cindy-run filter and treats tasks of the active identity as already present', async () => {
    const ownSessions = 'SharedProfile/Cindy/pi-agent-home/sessions';
    const otherDialogue = path.join(profile(), 'owners', 'other', 'dialogues', '2026-12', 'chat-9');
    await put(`${ownSessions}/mine.jsonl`, piTask('active-identity-task', project(), 'already mine'));
    await put(`${ownSessions}/theirs.jsonl`, piTask('other-identity-task', project(), 'draft the offer letter'));
    await put(`${ownSessions}/theirs-chat.jsonl`, piTask('other-identity-chat', otherDialogue, 'summarise the meeting'));

    const listed = await piAdapter.list(profileScan());
    const own = listed.sessions.filter((s) => ['active-identity-task', 'other-identity-task', 'other-identity-chat'].includes(s.sourceSessionId));
    expect(own).toHaveLength(3);
    expect(own.every((s) => s.ranByCindy === true && s.peerEdition === undefined)).toBe(true);

    const merged = mergeScannedSessions({
      settled: [{ adapter: { id: 'pi', label: 'Pi' }, result: { sessions: own, internalCount: 0 }, error: null }],
      existing: { imported: new Set(['pi:active-identity-task']), nativeDeleted: new Set() },
      env: {
        ...defaultClassifyEnv({
          appDataDir: path.dirname(profile()),
          dialogueRoots: [path.join(profile(), 'owners', 'active', 'dialogues')],
          ownEditionDir: profile(),
        }),
        homeDir: home,
        tempRoots: [],
      },
    });
    const candidates = new Map(merged.result.candidates.map((c) => [c.key, c]));
    expect([...candidates.keys()].sort()).toEqual(['pi:other-identity-chat', 'pi:other-identity-task']);
    expect(candidates.get('pi:other-identity-task')).toMatchObject({ hidden: 'cindy', dialogue: false, title: 'draft the offer letter' });
    expect(candidates.get('pi:other-identity-chat')).toMatchObject({ hidden: 'cindy', dialogue: true, groupKey: 'dialogue' });
    expect(merged.result.hiddenCounts).toMatchObject({ cindy: 2, imported: 1 });
  });

  it('lists their Codex tasks as Cindy-run and marks them to import the conversation without the shared thread', async () => {
    const sharedThread = '019dcd5a-6e54-7960-95e0-0000000000bb';
    const alsoExternal = '019dcd5a-6e54-7960-95e0-0000000000cc';
    const ownHome = path.join(profile(), 'codex-home');
    const externalHome = path.join(home, 'terminal-codex');
    const rollout = (threadId: string, request: string) => [
      { type: 'session_meta', payload: { id: threadId, cwd: project(), source: 'vscode', model_provider: 'cindy_gateway' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: request }] } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'on it' }] } },
    ];
    const rolloutName = (threadId: string) => `rollout-2026-11-12T10-00-00-${threadId}.jsonl`;
    const ownShared = await put(`SharedProfile/Cindy/codex-home/sessions/2026/11/12/${rolloutName(sharedThread)}`, rollout(sharedThread, 'review the contract'));
    const ownCopy = await put(`SharedProfile/Cindy/codex-home/sessions/${rolloutName(alsoExternal)}`, rollout(alsoExternal, 'continued inside Cindy'));
    const external = await put(`terminal-codex/sessions/2026/11/12/${rolloutName(alsoExternal)}`, rollout(alsoExternal, 'started in the terminal'));
    const threadTable = 'CREATE TABLE threads (id TEXT, cwd TEXT, thread_source TEXT, source TEXT, title TEXT, rollout_path TEXT, updated_at INTEGER, model_provider TEXT)';
    const ownDb = new Database(path.join(ownHome, 'state_5.sqlite'));
    ownDb.exec(threadTable);
    ownDb.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?,?,?)').run(sharedThread, project(), null, 'vscode', 'review the contract', ownShared, 1000, 'cindy_gateway');
    ownDb.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?,?,?)').run(alsoExternal, project(), null, 'vscode', 'continued inside Cindy', ownCopy, 9000, 'cindy_gateway');
    const externalDb = new Database(path.join(externalHome, 'state_5.sqlite'));
    externalDb.exec(threadTable);
    externalDb.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?,?,?)').run(alsoExternal, project(), null, 'vscode', 'started in the terminal', external, 2000, 'openai');
    externalDb.close();
    const ownRows = () => ownDb.prepare('SELECT id, cwd, rollout_path, model_provider FROM threads ORDER BY id').all();
    const before = ownRows();
    const spies = [
      vi.spyOn(codexSessions, 'discoverExternalCodexHomesSync').mockReturnValue([externalHome]),
      vi.spyOn(codexSessions, 'getDesktopCodexHome').mockReturnValue(ownHome),
      vi.spyOn(desktopRuntime, 'modelProvider').mockResolvedValue('cindy_openai'),
    ];
    try {
      const listed = await codexAdapter.list(profileScan());
      const shared = listed.sessions.find((s) => s.sourceSessionId === sharedThread)!;
      expect(shared).toMatchObject({ ranByCindy: true, conversationOnly: true, cwd: project(), title: 'review the contract' });
      expect(JSON.parse(shared.locator)).toMatchObject({ home: ownHome });
      const terminal = listed.sessions.find((s) => s.sourceSessionId === alsoExternal)!;
      expect(terminal).toMatchObject({ title: 'started in the terminal' });
      expect(terminal.ranByCindy).toBeUndefined();
      expect(terminal.conversationOnly).toBe(true);
      expect(JSON.parse(terminal.locator)).toMatchObject({ home: externalHome });

      const texts: unknown[] = [];
      for await (const message of codexAdapter.read(shared, { cindySessionId: 'x' })) texts.push(message.content);
      expect(texts).toEqual(['review the contract', 'on it']);
      expect(ownRows()).toEqual(before);
    } finally {
      for (const spy of spies) spy.mockRestore();
      ownDb.close();
    }
  });

  it('expands Pi settings.json backslash tilde sessionDir on win32 without altering ~name or POSIX behavior', async () => {
    const makeSession = (id: string, prompt: string) => [
      { type: 'session', id, version: 3, cwd: project(), timestamp: '2026-12-01T10:00:00Z' },
      { type: 'message', id: 'm1', parentId: null, timestamp: '2026-12-01T10:00:01Z', message: { role: 'user', content: prompt } },
    ];
    await put('custom-pi-sessions/s1.jsonl', makeSession('pi-tilde-custom', 'from custom'));
    const backslashDir = path.resolve(`${home}\\custom-pi-sessions`);
    await mkdir(backslashDir, { recursive: true });
    onTestFinished(() => rm(backslashDir, { recursive: true, force: true }));
    await writeFile(path.join(backslashDir, 's1.jsonl'), makeSession('pi-tilde-custom', 'from custom').map((l) => JSON.stringify(l)).join('\n') + '\n');
    await put('root-tilde-session.jsonl', makeSession('pi-tilde-root', 'from home root'));
    await put('.pi/agent/~other/s2.jsonl', makeSession('pi-tilde-named', 'from named'));

    const winSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    try {
      await put('.pi/agent/settings.json', JSON.stringify({ sessionDir: '~\\custom-pi-sessions' }));
      const winBackslash = await piAdapter.list({ homeDir: home, cindyUserDataDir: null });
      expect(winBackslash.sessions.map((s) => s.sourceSessionId)).toContain('pi-tilde-custom');

      await put('.pi/agent/settings.json', JSON.stringify({ sessionDir: '~/custom-pi-sessions' }));
      const winForward = await piAdapter.list({ homeDir: home, cindyUserDataDir: null });
      expect(winForward.sessions.map((s) => s.sourceSessionId)).toContain('pi-tilde-custom');

      await put('.pi/agent/settings.json', JSON.stringify({ sessionDir: '~' }));
      const winBare = await piAdapter.list({ homeDir: home, cindyUserDataDir: null });
      expect(winBare.sessions.map((s) => s.sourceSessionId)).toContain('pi-tilde-root');

      await put('.pi/agent/settings.json', JSON.stringify({ sessionDir: '~other' }));
      const winNamed = await piAdapter.list({ homeDir: home, cindyUserDataDir: null });
      expect(winNamed.sessions.map((s) => s.sourceSessionId)).toContain('pi-tilde-named');
    } finally {
      winSpy.mockRestore();
    }

    for (const platform of ['darwin', 'linux'] as const) {
      const posixSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
      try {
        await put('.pi/agent/settings.json', JSON.stringify({ sessionDir: '~\\custom-pi-sessions' }));
        const posixBackslash = await piAdapter.list({ homeDir: home, cindyUserDataDir: null });
        expect(posixBackslash.sessions.map((s) => s.sourceSessionId)).not.toContain('pi-tilde-custom');

        await put('.pi/agent/settings.json', JSON.stringify({ sessionDir: '~/custom-pi-sessions' }));
        const posixForward = await piAdapter.list({ homeDir: home, cindyUserDataDir: null });
        expect(posixForward.sessions.map((s) => s.sourceSessionId)).toContain('pi-tilde-custom');
      } finally {
        posixSpy.mockRestore();
      }
    }
  });
});
