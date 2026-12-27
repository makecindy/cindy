import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { installImportRuntime } from '../sessionImportOwnership';
import { invalidateImportScan, scanImportSources } from '../scan';
import { onImportProgress } from '../executor';
import { createSessionImportRemoteProvider } from '../remoteResource';
import { terminalResource } from '../terminalRelay';
import type { ImportJobView, SourceSession } from '../types';

const h = vi.hoisted(() => ({
  home: '',
  sources: [] as SourceSession[],
  rows: [] as { source: string; origin: string; sessionId: string; fingerprint: string }[],
  begin: vi.fn(),
  writeCards: vi.fn(),
  commits: [] as string[],
  abort: vi.fn(),
}));
vi.mock('../../remote-agent/controller/projectFiles.js', () => ({ claudeConfigDir: () => h.home }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'owner', ownerScopedUserDataPath: () => path.join(h.home, 'jobs'),
  getActiveDataOwnerPushStamp: () => undefined,
}));
vi.mock('../../localDb/client/current.js', () => ({
  getCurrentDbClientSnapshot: () => ({ userId: 'owner', clientEpoch: 1 }),
  getCurrentDbClientUserId: () => 'owner',
  getDbClient: () => ({
    query: async (sql: string) => sql.includes('FROM session_imports')
      ? h.rows.map(row => ({ ...row, sourceSessionId: row.origin, status: 'active' })) : [],
    queryOne: async () => null,
  }),
}));
vi.mock('../scanCandidateDirectories.js', () => ({ scanCandidateDirectories: async () => {} }));
vi.mock('../checkImportDirectory.js', () => ({ checkImportDirectory: async () => true }));
vi.mock('../../git-context/prRefsStore.js', () => ({ recordPrRefsForImportedMessages: async () => {} }));
vi.mock('../sources/index.js', async () => {
  const { codexAdapter } = await import('../sources/codex');
  const { claudeAdapter } = await import('../sources/claude');
  return {
    SOURCE_ADAPTERS: [{ id: 'codex', list: async () => ({ sessions: h.sources, internalCount: 0 }) }],
    adapterFor: (id: string) => id === 'codex' ? codexAdapter : claudeAdapter,
  };
});
vi.mock('../writer.js', () => ({
  createMessageSink: () => ({ written: 0, async push() { this.written++; }, async flush() {} }),
  writeImportCards: h.writeCards,
  runImportTx: async (args: { action: string; sessionId: string; sessionPatch: { sdkSessionId: string } }) => {
    if (args.action === 'begin') h.begin(args);
    if (args.action === 'abort') h.abort(args);
    if (args.action === 'commit') {
      const { record } = h.begin.mock.lastCall![0];
      h.rows.unshift({ sessionId: args.sessionId, origin: record.sourceSessionId, source: record.source, fingerprint: record.fingerprint });
      h.commits.push(args.sessionPatch.sdkSessionId);
    }
  },
}));

const thread = '019dcd5a-6e54-7960-95e0-0000000000aa';
const cwd = path.resolve('/work/example');
const provider = createSessionImportRemoteProvider();
const client = { protocolVersion: 1, primitives: ['session-import', 'terminal-relay-v1'] };
const context = { controllerDeviceId: 'phone' };

beforeEach(async () => {
  h.home = await mkdtemp(path.join(os.tmpdir(), 'terminal-relay-'));
  h.sources = [];
  h.rows = [];
  h.commits = [];
  h.begin.mockClear();
  h.abort.mockClear();
  invalidateImportScan();
  await mkdir(path.join(h.home, 'sessions'));
  installImportRuntime({
    scanPaths: () => ({ userData: null, appData: null, dialogues: [] }),
    resolveRoute: async (native: string) => ({ agentKind: native }),
    sessionCreated: vi.fn(), sendProgress: vi.fn(), modelProvider: async () => 'cindy_gateway',
    codex: async () => ({
      getDesktopCodexHome: () => h.home,
      findLatestStateDb: () => null,
      dumpCodexThreadStateRows: async () => ({ threads: [{ id: thread }], threadDynamicTools: [], threadSpawnEdges: [] }),
      importSharedCodexThread: async (params: { threadId: string; rolloutFilename: string; stateRows: { threads: { id: string }[] }; writeRollout(file: string): Promise<void> }) => {
        expect(params.stateRows.threads[0]!.id).toBe(params.threadId);
        const rolloutPath = path.join(h.home, 'sessions', params.rolloutFilename);
        await params.writeRollout(rolloutPath);
        return { rolloutPath };
      },
    }),
  } as unknown as Parameters<typeof installImportRuntime>[0]);
});
afterEach(async () => { await rm(h.home, { recursive: true, force: true }); });

async function fixture(source: 'claude' | 'codex') {
  const file = path.join(h.home, `rollout-2026-11-12T10-00-00-${thread}.jsonl`);
  const records = source === 'codex' ? [
    { type: 'session_meta', payload: { id: thread, cwd } },
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'call-1', output: 'private tool output' } },
  ] : [{ type: 'assistant', sessionId: thread, message: { content: [{ type: 'thinking', thinking: 'private reasoning' }] } }];
  await writeFile(file, records.map(item => JSON.stringify(item)).join('\n') + '\n');
  h.sources.push({
    source, sourceSessionId: thread, cwd, title: 'Example', archived: false,
    sizeBytes: 10, createdAt: 1, updatedAt: 2, locator: JSON.stringify({ file, home: h.home, threadId: thread }),
  });
  async function add(text: string, role = 'user') {
    const row = source === 'codex'
      ? { type: 'response_item', payload: { type: 'message', role, content: [{ type: 'input_text', text }] } }
      : { type: role, sessionId: thread, message: { content: [{ type: 'text', text }] } };
    await appendFile(file, JSON.stringify(row) + '\n');
  }
  await add('morning');
  const data = await terminalResource('terminal:projects');
  const group = data.projects![0]!;
  const list = () => terminalResource('terminal:list:' + group.id);
  const id = (await list()).sessions![0]!.id;
  return { file, list, add, preview: () => terminalResource('terminal:preview:' + id) };
}

async function resume({ id, revision }: Awaited<ReturnType<typeof terminalResource>>, confirmed = true) {
  const done = Promise.withResolvers<ImportJobView>();
  const off = onImportProgress(view => { if (view.status === 'done') done.resolve(view); });
  try {
    await provider.invoke!(context, {
      collectionId: 'session-import', actionId: 'continue-terminal', client, input: { id, revision, confirmed },
    } as never);
    return (await done.promise).items[0]!;
  } finally { off(); }
}

it.each(['codex', 'claude'] as const)('previews %s updates once and keeps independent native copies', async source => {
  const { file, add, list, preview } = await fixture(source);
  const stale = await preview();
  await add('afternoon');
  await add('tests passed', 'assistant');
  await expect(resume(stale)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect((await list()).sessions).toHaveLength(1);
  const fresh = await preview();
  expect((await preview()).messages).toEqual(fresh.messages);
  expect(fresh.messages?.map(m => m.text)).toEqual(['morning', 'afternoon', 'tests passed']);
  expect(JSON.stringify(fresh)).not.toContain(h.home);
  await expect(resume(fresh, false)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  expect(h.begin).not.toHaveBeenCalled();
  const original = await readFile(file, 'utf8');
  const first = await resume(fresh);
  expect(first).toMatchObject({ status: 'ready', mode: 'native', messagesWritten: 4 });
  expect(await readFile(file, 'utf8')).toBe(original);
  expect(await preview()).toMatchObject({ changed: false, sessionId: first.sessionId });
  await expect(resume(fresh)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await add('next day');
  if (source === 'codex') h.sources[0]!.conversationOnly = true;
  expect((await scanImportSources(true)).candidates).toEqual([]);
  const next = await preview();
  expect(next).toMatchObject({ changed: true, sessionId: first.sessionId });
  const second = await resume(next);
  expect(second.status).toBe('ready');
  expect(second.sessionId).not.toBe(first.sessionId);
  expect(new Set([thread, ...h.commits]).size).toBe(3);
  const root = path.join(h.home, source === 'codex' ? 'sessions' : 'projects');
  const files = await readdir(root, { recursive: true });
  const contents = await Promise.all(h.commits.map(id =>
    readFile(path.join(root, files.find(file => file.includes(id) && file.endsWith('.jsonl'))!), 'utf8')));
  expect(contents[0]).toContain('tests passed');
  expect(contents[0]).not.toContain('next day');
  expect(contents[1]).toContain('next day');
  if (source === 'codex') expect(contents[1]).toContain('cindy_gateway');
  expect((await list()).sessions).toHaveLength(1);
  expect(await preview()).toMatchObject({ changed: false, sessionId: second.sessionId });
});

it('aborts when the terminal changes during copying', async () => {
  const { add, preview } = await fixture('codex');
  h.writeCards.mockImplementationOnce(() => add('still writing'));
  expect((await resume(await preview())).status).toBe('failed');
  expect(h.abort).toHaveBeenCalledOnce();
  expect(h.commits).toHaveLength(0);
});

it('excludes hidden projects and gates previews for older clients', async () => {
  await fixture('claude');
  const entry = h.sources[0]!;
  h.sources = [{ ranByCindy: true }, { peerEdition: true }, { archived: true }, { dialogue: true }, { cwd: os.tmpdir() }]
    .map((flags, i) => ({ ...entry, ...flags, sourceSessionId: String(i) }));
  expect((await terminalResource('terminal:projects')).projects).toEqual([]);
  await expect(provider.get!(context, {
    ref: { collectionId: 'session-import', kind: 'import', id: 'terminal:projects' },
    client: { ...client, primitives: ['session-import'] },
  } as never)).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

it('bounds the preview without persisting the transcript', async () => {
  const { add, preview } = await fixture('claude');
  for (let i = 0; i < 9; i++) await add('message-' + i);
  await add('x'.repeat(2000));
  const result = await preview();
  expect(result.messages).toHaveLength(8);
  expect(result.messages?.[0]?.text).toBe('message-2');
  expect(result.messages?.at(-1)?.text).toBe('x'.repeat(1500) + '…');
  expect(h.begin).not.toHaveBeenCalled();
});
