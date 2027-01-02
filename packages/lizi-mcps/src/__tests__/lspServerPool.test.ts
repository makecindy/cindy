import { getEventListeners } from 'node:events';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FILE_SIZE_LIMIT_BYTES } from '../lsp/_shared.js';
import { createCindyLspMcpServer } from '../lsp/lsp-mcp-server.js';
import { LspServerPool } from '../lsp/server/lsp-server-pool.js';
import { registerWorkspaceSymbolTool } from '../lsp/tools/workspace-symbol.js';

const SERVER = `
import fs from 'node:fs';
const has = (name) => fs.existsSync(name);
fs.appendFileSync('starts', process.pid + '\\n');
if (has('exit-on-start')) {
  fs.writeSync(2, 'Cannot load TypeScript\\n');
  process.exit(1);
}
const docs = new Map();
const synced = [];
const waiting = [];
const asked = [];
let options;
let loading = false;
let diagnosed = false;
let input = Buffer.alloc(0);
function send(message) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }));
  process.stdout.write(Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\\r\\n\\r\\n'), body]));
}
function diagnose(uri) {
  diagnosed = true;
  if (options.capabilities.textDocument.publishDiagnostics) send({ method: 'textDocument/publishDiagnostics', params: { uri, diagnostics: [] } });
}
function handle({ id, method, params }) {
  if (method === 'exit') process.exit(0);
  if (method.startsWith('textDocument/did')) {
    const { uri, version } = params.textDocument;
    synced.push([method.slice('textDocument/'.length), uri.split('/').at(-1), version].filter(Boolean).join(' '));
    if (method === 'textDocument/didOpen') {
      docs.set(uri, params.textDocument.text);
      if (uri.endsWith('/loading.ts')) loading = true;
      else diagnose(uri);
    }
    if (method === 'textDocument/didChange') docs.set(uri, params.contentChanges[0].text);
    if (method === 'textDocument/didClose') docs.delete(uri);
  }
  if (id === undefined) return;
  if (method.startsWith('textDocument/')) asked.push(method.slice('textDocument/'.length) + ' ' + params.position?.line + ':' + params.position?.character);
  if (params?.query === 'found' || method.startsWith('callHierarchy/')) asked.push(method);
  if (has('hold-prepare') && method === 'textDocument/prepareCallHierarchy' && params.position.line === 1) {
    const range = { start: { line: 1, character: 0 }, end: { line: 1, character: 1 } };
    waiting.push({ id, result: [{ name: 'target', kind: 12, uri: params.textDocument.uri, range, selectionRange: range }] });
    return;
  }
  if (params?.query === 'asked') {
    send({ id, result: asked });
    return;
  }
  if (method === 'initialize' && has('reject-initialize')) {
    send({ id, error: { code: -32603, message: 'Unsupported workspace' } });
    return;
  }
  if (method === 'initialize') options = params;
  if (method === 'initialize' && has('delay-initialize')) {
    setTimeout(() => send({ id, result: {} }), 80);
    return;
  }
  if (params?.query === 'finish') {
    loading = false;
    waiting.splice(0).forEach(send);
  }
  if (params?.query === 'diagnose') diagnose('file:///loading.ts');
  if (has('no-call-hierarchy') && method === 'textDocument/prepareCallHierarchy') {
    send({ id, error: { code: -32601, message: 'Unhandled method' } });
    return;
  }
  if (params?.query === 'hold' || (loading && method === 'textDocument/prepareCallHierarchy')) {
    waiting.push({ id, result: null });
    return;
  }
  if (params?.query === 'waiting') {
    send({ id, result: waiting });
    return;
  }
  if (params?.query === 'crash') {
    fs.writeSync(2, 'fixture ran out of memory\\n');
    process.exit(3);
  }
  if (params?.query === 'synced') {
    send({ id, result: synced });
    return;
  }
  if (params?.query === 'garble') {
    process.stdout.write('Content-Length: nope\\r\\n\\r\\n');
    return;
  }
  if (params?.query === 'stop-reading') {
    fs.closeSync(0);
    setInterval(() => {}, 60_000);
    return;
  }
  if (params?.query === 'stop-stdout') {
    fs.closeSync(1);
    setInterval(() => {}, 60_000);
    return;
  }
  const partial = loading || !diagnosed;
  const uri = params?.textDocument?.uri;
  const found = { name: partial ? 'from one file' : 'whole project', kind: 12, location: { uri: [...docs.keys()][0], range: { start: { line: 0 } } } };
  send({ id, result: {
    'textDocument/documentSymbol': [{ name: 'outline' }],
    'textDocument/hover': { contents: partial ? 'from one file' : docs.get(uri) ?? 'not open' },
    'textDocument/definition': [found],
    'textDocument/references': [found],
    'workspace/symbol': params?.query === 'found' ? [found] : null,
  }[method] ?? null });
}
process.stdin.on('data', (chunk) => {
  input = Buffer.concat([input, chunk]);
  for (;;) {
    const end = input.indexOf('\\r\\n\\r\\n');
    if (end < 0) return;
    const start = end + 4;
    const length = Number(/Content-Length: (\\d+)/.exec(input.toString('latin1', 0, end))[1]);
    if (input.length < start + length) return;
    const message = JSON.parse(input.toString('utf8', start, start + length));
    input = input.subarray(start + length);
    handle(message);
  }
});
`;

const LANGUAGE = 'typescript';
const FIRST = { line: 0, character: 0 };

let root: string;
let workdir: string;
let pool: LspServerPool;
const warn = vi.fn();

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'lsp-pool-')));
  workdir = path.join(root, 'project');
  const lib = path.join(root, 'lsp-servers', 'typescript-language-server', 'node_modules', 'typescript-language-server', 'lib');
  fs.mkdirSync(workdir);
  fs.mkdirSync(lib, { recursive: true });
  fs.writeFileSync(path.join(lib, 'cli.mjs'), SERVER);
  const typescript = path.join(lib, '../../typescript/lib');
  fs.mkdirSync(typescript, { recursive: true });
  fs.writeFileSync(path.join(typescript, 'tsserver.js'), '');
  warn.mockClear();
  const logger = { trace: vi.fn(), info: vi.fn(), debug: vi.fn(), warn, error: vi.fn() };
  pool = new LspServerPool({ userDataPath: root, logger });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await pool.shutdown();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const query = () => pool.getOrSpawn(workdir, LANGUAGE);
const startedPids = () => fs.readFileSync(path.join(workdir, 'starts'), 'utf8').trim().split('\n').map(Number);

async function crash() {
  await expect((await query()).workspaceSymbol('crash')).rejects.toThrow('language server exited unexpectedly (3)');
}

async function hover(file: string) {
  const server = await query();
  return server.hover(await server.ensureFileOpen(file), FIRST);
}

function isRunning(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('LspServerPool', () => {
  it('starts a new server on the next query after an exit and opens files again', async () => {
    const file = path.join(workdir, 'a.ts');
    fs.writeFileSync(file, 'before');
    expect(await hover(file)).toEqual({ contents: 'before' });

    await crash();
    expect(startedPids()).toHaveLength(1);

    fs.writeFileSync(file, 'after');
    expect(await hover(file)).toEqual({ contents: 'after' });
    expect(startedPids()).toHaveLength(2);
  });

  it('starts one server for concurrent queries after an exit', async () => {
    await crash();
    const [first, second] = await Promise.all([query(), query()]);
    expect(first).toBe(second);
    await expect(first.workspaceSymbol('')).resolves.toBeNull();
    expect(startedPids()).toHaveLength(2);
  });

  it('stops restarting after repeated exits, reports why, and allows a restart later', async () => {
    for (let count = 0; count < 3; count += 1) await crash();

    for (let count = 0; count < 2; count += 1) {
      await vi.waitFor(() => expect(query()).rejects.toMatchObject({
        code: 'LSP_NOT_READY',
        message: expect.stringMatching(/3 times[\s\S]*exited unexpectedly \(3\)[\s\S]*fixture ran out of memory/),
      }));
    }
    expect(startedPids()).toHaveLength(3);

    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 5 * 60_000);
    await expect((await query()).workspaceSymbol('')).resolves.toBeNull();
    expect(startedPids()).toHaveLength(4);
  });

  it.each([
    { flag: 'exit-on-start', first: 'language server exited unexpectedly (1)', reason: 'Cannot load TypeScript' },
    { flag: 'reject-initialize', first: 'Unsupported workspace', reason: 'Unsupported workspace' },
  ])('limits servers that never start and leaves none running ($flag)', async ({ flag, first, reason }) => {
    fs.writeFileSync(path.join(workdir, flag), '');
    for (let count = 0; count < 3; count += 1) await expect(query()).rejects.toThrow(first);

    await vi.waitFor(() => expect(query()).rejects.toMatchObject({
      code: 'LSP_NOT_READY',
      message: expect.stringContaining(reason),
    }));
    expect(startedPids()).toHaveLength(3);
    expect(startedPids().filter(isRunning)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('replaces a server that stopped reading but keeps running', async () => {
    const file = path.join(workdir, 'large.ts');
    fs.writeFileSync(file, 'x'.repeat(4 * 1024 * 1024));
    const waiting = (await query()).workspaceSymbol('stop-reading').catch((err: Error) => err);
    await expect(hover(file)).rejects.toThrow();

    await expect((await query()).workspaceSymbol('')).resolves.toBeNull();
    expect(await waiting).toBeInstanceOf(Error);
    await vi.waitFor(() => expect(startedPids().map(isRunning)).toEqual([false, true]));
  });

  it('does not start a server after shutdown', async () => {
    await crash();
    await pool.shutdown();
    await expect(query()).rejects.toMatchObject({ code: 'LSP_NOT_READY' });
    expect(startedPids()).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32')('replaces a server that closes stdout while keeping the process alive', async () => {
    await expect((await query()).workspaceSymbol('stop-stdout')).rejects.toThrow('stdout closed unexpectedly');
    await expect((await query()).workspaceSymbol('')).resolves.toBeNull();
    await vi.waitFor(() => expect(startedPids().map(isRunning)).toEqual([false, true]));
  });

  it('rejects an in-flight startup with LSP_NOT_READY and stops the child when shutdown races initialize', async () => {
    fs.writeFileSync(path.join(workdir, 'delay-initialize'), '');
    const pending = query();
    await vi.waitFor(() => expect(fs.existsSync(path.join(workdir, 'starts'))).toBe(true));
    const shuttingDown = pool.shutdown();
    await expect(pending).rejects.toMatchObject({ code: 'LSP_NOT_READY' });
    await shuttingDown;
    await vi.waitFor(() => expect(startedPids().filter(isRunning)).toEqual([]));
  });
});

describe('open files', () => {
  const synced = async () => (await query()).workspaceSymbol('synced');
  const source = (name: string, text: string) => {
    const file = path.join(workdir, name);
    fs.writeFileSync(file, text);
    return file;
  };

  it('sends new content once after an external edit, even when size and mtime stay the same', async () => {
    const file = source('a.ts', 'before');
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(file, past, past);
    expect(await hover(file)).toEqual({ contents: 'before' });

    fs.writeFileSync(file, 'edited');
    fs.utimesSync(file, past, past);
    expect(await hover(file)).toEqual({ contents: 'edited' });

    fs.utimesSync(file, new Date(), new Date());
    expect(await hover(file)).toEqual({ contents: 'edited' });
    expect(await synced()).toEqual(['didOpen a.ts 1', 'didChange a.ts 2']);
  });

  it('updates other open files before answering a query', async () => {
    const a = source('a.ts', 'a');
    const b = source('b.ts', 'b1');
    await hover(b);
    await hover(a);

    fs.writeFileSync(b, 'b2');
    await hover(a);
    expect(await synced()).toEqual(['didOpen b.ts 1', 'didOpen a.ts 1', 'didChange b.ts 2']);
  });

  it('closes a deleted file, reports it, and opens it again once it is back', async () => {
    const a = source('a.ts', 'a');
    const b = source('b.ts', 'b1');
    await hover(b);

    fs.rmSync(b);
    await hover(a);
    await expect(hover(b)).rejects.toThrow('ENOENT');
    source('b.ts', 'b2');
    expect(await hover(b)).toEqual({ contents: 'b2' });
    expect(await synced()).toEqual(['didOpen b.ts 1', 'didClose b.ts', 'didOpen a.ts 1', 'didOpen b.ts 1']);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(['EACCES', 'EIO'])('warns once with only the %s code when another open file becomes unreadable', async (code) => {
    const a = source('a.ts', 'a');
    const b = source('b.ts', 'private source');
    await hover(b);
    await hover(a);

    fs.appendFileSync(b, ' edited');
    const readFile = fsPromises.readFile.bind(fsPromises);
    vi.spyOn(fsPromises, 'readFile').mockImplementation(async (file, options) => {
      if (file === b) throw Object.assign(new Error(`Cannot read ${b}: private source`), { code, path: b });
      return readFile(file, options);
    });

    await expect(hover(a)).resolves.toEqual({ contents: 'a' });
    await expect(hover(a)).resolves.toEqual({ contents: 'a' });
    expect(await synced()).toEqual(['didOpen b.ts 1', 'didOpen a.ts 1', 'didClose b.ts']);
    expect(warn.mock.calls).toEqual([['LSP open document sync failed', { code }]]);
  });

  it('closes a file that grows past the size limit', async () => {
    const file = source('a.ts', 'a');
    await hover(file);

    fs.truncateSync(file, FILE_SIZE_LIMIT_BYTES + 1);
    await expect(hover(file)).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' });
    expect(await synced()).toEqual(['didOpen a.ts 1', 'didClose a.ts']);
  });

  it('keeps versions in order across concurrent queries', async () => {
    const file = source('a.ts', 'v1');
    for (const version of [1, 2, 3]) {
      fs.writeFileSync(file, `v${version}`);
      expect(await Promise.all([hover(file), hover(file), hover(file)])).toEqual(
        Array(3).fill({ contents: `v${version}` }),
      );
    }
    expect(await synced()).toEqual(['didOpen a.ts 1', 'didChange a.ts 2', 'didChange a.ts 3']);
  });
});

describe('project loading', () => {
  const whole = [expect.objectContaining({ name: 'whole project' })];
  const command = async (name: string) => (await query()).workspaceSymbol(name);
  const load = async () => {
    await command('finish');
    await command('diagnose');
  };
  const openLoadingFile = async () => {
    const file = path.join(workdir, 'loading.ts');
    fs.writeFileSync(file, 'whole project');
    const server = await query();
    return { server, uri: await server.ensureFileOpen(file) };
  };

  const asked = async () => (await command('asked')) as unknown as string[];
  const stillLoading = { code: 'LSP_TIMEOUT', message: expect.stringMatching(/still loading[\s\S]*try again/) };

  const connect = async () => {
    const client = new Client({ name: 'test', version: '1.0.0' });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createCindyLspMcpServer({ workdir, pool }).connect(serverSide);
    await client.connect(clientSide);
    return client;
  };

  it('leaves the wait at once when the only caller cancels, and drops its check', async () => {
    const { server, uri } = await openLoadingFile();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const abort = new AbortController();
    let left = false;
    const answer = server.references(uri, FIRST, true, abort.signal).catch(() => {
      left = true;
    });
    await command('waiting');
    abort.abort();
    await command('waiting');
    expect(left).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    const next = server.hover(uri, FIRST);
    expect(await command('waiting')).toHaveLength(2);
    await load();
    await next;
    await answer;
    expect((await asked()).filter((line) => line.startsWith('references'))).toEqual([]);
  });

  it('sends no loading check for a call cancelled before it started to wait', async () => {
    const { server, uri } = await openLoadingFile();
    const abort = new AbortController();
    abort.abort();
    const answer = server.references(uri, FIRST, true, abort.signal).catch(() => 'cancelled');
    expect(await command('waiting')).toEqual([]);
    expect(await answer).toBe('cancelled');
  });

  it('keeps a shared check for the other caller when one cancels', async () => {
    const { server, uri } = await openLoadingFile();
    const abort = new AbortController();
    const other = new AbortController();
    const cancelled = server.references(uri, FIRST, true, abort.signal).catch(() => 'cancelled');
    const kept = server.references(uri, FIRST, true, other.signal);
    expect(await command('waiting')).toHaveLength(1);
    abort.abort();
    expect(await cancelled).toBe('cancelled');

    const joined = server.hover(uri, FIRST);
    expect(await command('waiting')).toHaveLength(1);
    await load();
    expect(await kept).toEqual(whole);
    expect(await joined).toEqual({ contents: 'whole project' });
    expect(getEventListeners(abort.signal, 'abort')).toEqual([]);
    expect(getEventListeners(other.signal, 'abort')).toEqual([]);
  });

  it('asks for no callers when lsp_incoming_calls is cancelled during its own query', async () => {
    fs.writeFileSync(path.join(workdir, 'hold-prepare'), '');
    fs.writeFileSync(path.join(workdir, 'a.ts'), 'content');
    const client = await connect();
    const abort = new AbortController();
    const call = { name: 'lsp_incoming_calls', arguments: { file: 'a.ts', line: 2, character: 1 } };
    const cancelled = expect(client.callTool(call, undefined, { signal: abort.signal })).rejects.toThrow();
    await vi.waitFor(async () => expect(await command('waiting')).toHaveLength(1));
    abort.abort();
    await cancelled;
    await command('finish');
    await command('waiting');
    expect(await asked()).not.toContain('callHierarchy/incomingCalls');
    await client.close();
  });

  it('shares one loading check between queries for the same file and content', async () => {
    const { server, uri } = await openLoadingFile();
    const answers = Promise.all([
      server.references(uri, FIRST, true),
      server.hover(uri, FIRST),
      server.definition(uri, FIRST),
    ]);
    expect(await command('waiting')).toHaveLength(1);
    await load();
    expect(await answers).toEqual([whole, { contents: 'whole project' }, whole]);

    await server.references(uri, FIRST, true);
    expect((await asked()).filter((line) => line.startsWith('prepareCallHierarchy'))).toHaveLength(2);
  });

  it('does not share a check once the file has changed', async () => {
    const { server, uri } = await openLoadingFile();
    const before = server.hover(uri, FIRST);
    fs.writeFileSync(path.join(workdir, 'loading.ts'), 'edited while loading');
    await server.ensureFileOpen(path.join(workdir, 'loading.ts'));
    const after = Promise.all([server.hover(uri, FIRST), server.hover(uri, FIRST)]);
    expect(await command('waiting')).toHaveLength(2);
    await load();
    const edited = { contents: 'edited while loading' };
    expect(await before).toEqual(edited);
    expect(await after).toEqual([edited, edited]);
  });

  it('gives a query that joins a check late its own 30 seconds', async () => {
    const { server, uri } = await openLoadingFile();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const first = expect(server.references(uri, FIRST, true)).rejects.toMatchObject(stillLoading);
    vi.advanceTimersByTime(25_000);
    const joined = server.hover(uri, FIRST);
    expect(await command('waiting')).toHaveLength(1);
    vi.advanceTimersByTime(5_000);
    await first;
    const next = server.definition(uri, FIRST);
    expect(await command('waiting')).toHaveLength(2);
    await load();
    expect(await joined).toEqual({ contents: 'whole project' });
    expect(await next).toEqual(whole);
  });

  it('drops an unanswered check after 30 seconds without sending the query, and checks again next time', async () => {
    const { server, uri } = await openLoadingFile();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const answers = Promise.all([
      expect(server.references(uri, FIRST, true)).rejects.toMatchObject(stillLoading),
      expect(server.hover(uri, FIRST)).rejects.toMatchObject(stillLoading),
    ]);
    await command('waiting');
    vi.advanceTimersByTime(30_000);
    await answers;
    expect(vi.getTimerCount()).toBe(0);
    expect(await asked()).not.toEqual(expect.arrayContaining(['references 0:0']));
    expect(await asked()).not.toEqual(expect.arrayContaining(['hover 0:0']));

    const later = server.references(uri, FIRST, true);
    expect(await command('waiting')).toHaveLength(2);
    await load();
    expect(await later).toEqual(whole);
  });

  it.each([
    { tool: 'lsp_hover', sent: 'hover 1:0' },
    { tool: 'lsp_goto_definition', sent: 'definition 1:0' },
    { tool: 'lsp_find_references', sent: 'references 1:0' },
    { tool: 'lsp_incoming_calls', sent: 'prepareCallHierarchy 1:0' },
    { tool: 'lsp_workspace_symbol', sent: 'workspace/symbol' },
  ])('sends no query for a cancelled $tool call, and still answers one that was not cancelled', async ({ tool, sent }) => {
    await openLoadingFile();
    const client = await connect();
    const call = {
      name: tool,
      arguments: tool === 'lsp_workspace_symbol'
        ? { anchorFile: 'loading.ts', query: 'found' }
        : { file: 'loading.ts', line: 2, character: 1 },
    };
    const abort = new AbortController();
    const cancelled = expect(client.callTool(call, undefined, { signal: abort.signal })).rejects.toThrow();
    await vi.waitFor(async () => expect(await command('waiting')).not.toEqual([]));
    const kept = client.callTool(call);
    abort.abort();
    await cancelled;
    await load();
    await kept;
    expect((await asked()).filter((line) => line === sent)).toEqual([sent]);
    await client.close();
  });

  it('answers an outline at once and holds other queries until the project has loaded', async () => {
    const { server, uri } = await openLoadingFile();
    const answers = Promise.all([
      server.hover(uri, FIRST),
      server.definition(uri, FIRST),
      server.references(uri, FIRST, true),
    ]);
    expect(await server.documentSymbol(uri)).toEqual([{ name: 'outline' }]);
    await load();
    expect(await answers).toEqual([{ contents: 'whole project' }, whole, whole]);
  });

  it('holds a symbol search until the project of its anchor file has loaded', async () => {
    await openLoadingFile();
    const register = vi.fn();
    registerWorkspaceSymbolTool({ register, deps: { workdir, pool } } as never);
    const answer = register.mock.calls[0][0].handler({ anchorFile: 'loading.ts', query: 'found' });
    await vi.waitFor(async () => expect(await command('waiting')).not.toEqual([]));
    await load();
    expect(await answer).toContain('whole project');
  });

  it('waits for the first diagnostics, which end loading when there is no tsconfig', async () => {
    const { server, uri } = await openLoadingFile();
    await command('finish');
    const answer = server.references(uri, FIRST, true);
    await command('waiting');
    await command('diagnose');
    expect(await answer).toEqual(whole);
  });

  it('waits for another project after the first one has loaded', async () => {
    const first = path.join(workdir, 'a.ts');
    fs.writeFileSync(first, 'first project');
    expect(await hover(first)).toEqual({ contents: 'first project' });

    const { server, uri } = await openLoadingFile();
    const answer = server.references(uri, FIRST, true);
    await command('waiting');
    await command('finish');
    expect(await answer).toEqual(whole);
  });

  it('says that the project is still loading after 30 seconds, and answers later', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { server, uri } = await openLoadingFile();
    const tooEarly = expect(server.references(uri, FIRST, true)).rejects.toMatchObject({
      code: 'LSP_TIMEOUT',
      message: expect.stringContaining('still loading'),
    });
    vi.advanceTimersByTime(30_000);
    await tooEarly;
    expect(await server.documentSymbol(uri)).toEqual([{ name: 'outline' }]);

    await load();
    expect(await server.references(uri, FIRST, true)).toEqual(whole);
  });

  it('keeps waiting for a slow answer once the project has loaded', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { server, uri } = await openLoadingFile();
    await load();
    const slow = server.workspaceSymbol('hold', uri);
    while (!(await command('waiting'))?.length);
    vi.advanceTimersByTime(30_000);
    await command('finish');
    await expect(slow).resolves.toBeNull();
  });

  it.each([
    { event: 'exit', stage: 'loading check is unanswered', checked: false, command_: 'crash', reason: 'exited unexpectedly (3)' },
    { event: 'exit', stage: 'first diagnostics are missing', checked: true, command_: 'crash', reason: 'exited unexpectedly (3)' },
    { event: 'broken stream', stage: 'loading check is unanswered', checked: false, command_: 'garble', reason: 'invalid Content-Length' },
    { event: 'broken stream', stage: 'first diagnostics are missing', checked: true, command_: 'garble', reason: 'invalid Content-Length' },
  ])('reports an $event at once while the $stage', async ({ checked, command_, reason }) => {
    const { server, uri } = await openLoadingFile();
    if (checked) await command('finish');
    const answer = expect(server.references(uri, FIRST, true)).rejects.toThrow(reason);
    await command('waiting');
    await expect(command(command_)).rejects.toThrow(reason);
    await answer;
    expect(await command('waiting')).toEqual([]);
    expect(startedPids()).toHaveLength(2);
  });

  it.each([
    { stage: 'loading check is unanswered', checked: false },
    { stage: 'first diagnostics are missing', checked: true },
  ])('ends a waiting query when the pool shuts down while the $stage', async ({ checked }) => {
    const { server, uri } = await openLoadingFile();
    if (checked) await command('finish');
    const answer = expect(server.references(uri, FIRST, true)).rejects.toThrow();
    await command('waiting');
    await pool.shutdown();
    await answer;
  });

  it('stops waiting after 30 seconds when the first diagnostics never arrive', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { server, uri } = await openLoadingFile();
    await command('finish');
    const answer = expect(server.references(uri, FIRST, true)).rejects.toMatchObject({ code: 'LSP_TIMEOUT' });
    await command('waiting');
    vi.advanceTimersByTime(30_000);
    await answer;
  });

  it('answers a server that has nothing left to load without any timer passing', async () => {
    const file = path.join(workdir, 'a.ts');
    fs.writeFileSync(file, 'content');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const server = await query();
    const uri = await server.ensureFileOpen(file);
    expect(await server.references(uri, FIRST, true)).toEqual(whole);
    expect(await server.references(uri, FIRST, true)).toEqual(whole);
  });

  it('answers from the new content when the file changes while the project is loading', async () => {
    const { server, uri } = await openLoadingFile();
    const answer = server.hover(uri, FIRST);
    await command('waiting');
    fs.writeFileSync(path.join(workdir, 'loading.ts'), 'edited while loading');
    await load();
    expect(await answer).toEqual({ contents: 'edited while loading' });
    expect(await command('synced')).toEqual(['didOpen loading.ts 1', 'didChange loading.ts 2']);
  });

  it('does not answer for a file that was deleted while the project was loading', async () => {
    const { server, uri } = await openLoadingFile();
    const answer = expect(server.hover(uri, FIRST)).rejects.toThrow('ENOENT');
    await command('waiting');
    fs.rmSync(path.join(workdir, 'loading.ts'));
    await load();
    await answer;
    expect(await command('synced')).toEqual(['didOpen loading.ts 1', 'didClose loading.ts']);
  });

  it('still answers when the server cannot handle the loading check', async () => {
    fs.writeFileSync(path.join(workdir, 'no-call-hierarchy'), '');
    const file = path.join(workdir, 'a.ts');
    fs.writeFileSync(file, 'content');
    expect(await hover(file)).toEqual({ contents: 'content' });
  });
});
