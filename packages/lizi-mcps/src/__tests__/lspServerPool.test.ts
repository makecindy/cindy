import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FILE_SIZE_LIMIT_BYTES } from '../lsp/_shared.js';
import { LspServerPool } from '../lsp/server/lsp-server-pool.js';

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
let input = Buffer.alloc(0);
function send(message) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }));
  process.stdout.write(Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\\r\\n\\r\\n'), body]));
}
function handle({ id, method, params }) {
  if (method === 'exit') process.exit(0);
  if (method.startsWith('textDocument/did')) {
    const { uri, version } = params.textDocument;
    synced.push([method.slice('textDocument/'.length), uri.split('/').at(-1), version].filter(Boolean).join(' '));
    if (method === 'textDocument/didOpen') docs.set(uri, params.textDocument.text);
    if (method === 'textDocument/didChange') docs.set(uri, params.contentChanges[0].text);
    if (method === 'textDocument/didClose') docs.delete(uri);
  }
  if (id === undefined) return;
  if (method === 'initialize' && has('reject-initialize')) {
    send({ id, error: { code: -32603, message: 'Unsupported workspace' } });
    return;
  }
  if (method === 'initialize' && has('delay-initialize')) {
    setTimeout(() => send({ id, result: {} }), 80);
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
  send({ id, result: method === 'textDocument/hover' ? { contents: docs.get(params.textDocument.uri) ?? 'not open' } : null });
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
