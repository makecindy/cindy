import { promises as fsp } from 'node:fs';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const loggerWarn = vi.hoisted(() => vi.fn());
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ trace() {}, debug() {}, info() {}, warn: loggerWarn, error() {}, fatal() {} }),
}));

import { defaultClassifyEnv } from '../classify';
import { mergeScannedSessions } from '../scan';
import { claudeAdapter } from '../sources/claude';
import type { NormalizedMessage, SourceSession } from '../types';

const MB = 1024 * 1024;
const PROMPT = 'what is wrong in this screenshot';
const AT = '2026-12-01T10:00:00.000Z';
const SESSION = '11111111-2222-4333-8444-555555555555';

let root: string;
let cwd: string;
let file: string;
let previousConfigDir: string | undefined;

const record = (type: 'user' | 'assistant', content: unknown, sessionId = SESSION) => JSON.stringify({
  parentUuid: null, isSidechain: false, type, message: { role: type, content }, uuid: `${type}-${Math.random()}`,
  timestamp: AT, entrypoint: 'cli', cwd, sessionId,
});
const image = (base64Bytes: number) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(base64Bytes) } });
const screenshot = (base64Bytes: number) => record('user', [image(base64Bytes), { type: 'text', text: PROMPT }]);
const reply = record.bind(null, 'assistant');
const titleRecord = (type: 'custom-title' | 'ai-title', value: string) => JSON.stringify(
  type === 'custom-title' ? { type, customTitle: value, sessionId: SESSION } : { type, aiTitle: value, sessionId: SESSION },
);
const rawLine = (bytes: number) => {
  const base = record('assistant', '');
  return `${base}${' '.repeat(bytes - Buffer.byteLength(base) - 1)}\n`;
};
const followUp = () => [reply([{ type: 'text', text: 'the button overlaps' }]), record('user', 'please fix it')];
const put = (lines: string[], tail = '\n') => writeFile(file, lines.join('\n') + tail);

async function listed(): Promise<SourceSession | undefined> {
  const result = await claudeAdapter.list({ homeDir: root, cindyUserDataDir: null });
  return result.sessions.find((session) => session.sourceSessionId === SESSION);
}

async function read(session: SourceSession): Promise<NormalizedMessage[]> {
  const out: NormalizedMessage[] = [];
  for await (const message of claudeAdapter.read(session, { cindySessionId: 'x' })) out.push(message);
  return out;
}

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'cindy-claude-head-'));
  cwd = path.join(root, 'work');
  await mkdir(cwd, { recursive: true });
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
});

beforeEach(async () => {
  loggerWarn.mockClear();
  const project = path.join(root, 'claude', 'projects', '-work');
  await rm(path.join(root, 'claude'), { recursive: true, force: true });
  await mkdir(project, { recursive: true });
  file = path.join(project, `${SESSION}.jsonl`);
});

afterAll(async () => {
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
  await rm(root, { recursive: true, force: true });
});

describe('Claude Code import with a large first message', () => {
  it.each([50_000, 400_000, 1_500_000])('lists and natively imports a first screenshot of %i base64 bytes', async (bytes) => {
    await put([screenshot(bytes), ...followUp()]);
    const session = (await listed())!;
    expect(session).toMatchObject({ title: PROMPT, cwd });
    const messages = await read(session);
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(messages[0]!.images?.[0]?.base64Data).toHaveLength(bytes);
    const native = await claudeAdapter.materialize!(session, { cindySessionId: 'x' });
    await expect(claudeAdapter.verify!(native!, session)).resolves.toEqual({ ok: true });
  });

  it('keeps the title written after the first reply, like a small task', async () => {
    await put([screenshot(1_500_000), ...followUp(), JSON.stringify({ type: 'ai-title', aiTitle: 'Button overlap', sessionId: SESSION })]);
    expect(await listed()).toMatchObject({ title: 'Button overlap', cwd });
  });

  it('keeps a title at the end of a transcript beyond 400 lines', async () => {
    await put([
      record('user', PROMPT),
      ...Array.from({ length: 401 }, () => reply([{ type: 'text', text: 'ok' }])),
      titleRecord('custom-title', '旧标题'),
      titleRecord('custom-title', '最新标题'),
    ]);
    expect(await listed()).toMatchObject({ title: '最新标题' });
  });

  it('keeps a title after the first 384KB', async () => {
    await put([record('user', PROMPT), reply([{ type: 'text', text: 'x'.repeat(400_000) }]), titleRecord('custom-title', '改名后的会话')]);
    expect(await listed()).toMatchObject({ title: '改名后的会话' });
  });

  it('keeps a title at the end of a transcript larger than 16MB', async () => {
    await put([record('user', PROMPT), reply([{ type: 'text', text: 'x'.repeat(17 * MB) }]), titleRecord('custom-title', '超过十六兆')]);
    expect(await listed()).toMatchObject({ title: '超过十六兆' });
  });

  it('keeps a head custom title when only an ai title is in the tail', async () => {
    await put([
      titleRecord('custom-title', '手动命名'),
      record('user', PROMPT),
      reply([{ type: 'text', text: 'x'.repeat(400_000) }]),
      titleRecord('ai-title', 'AI 命名'),
    ]);
    expect(await listed()).toMatchObject({ title: '手动命名' });
  });

  it('trims only a partial first tail line at the window boundary', async () => {
    const first = `${record('user', PROMPT)}\r\n`;
    const prefix = 400 * 1024;
    const boundaryTitle = `${titleRecord('custom-title', '边界标题')}\r\n`;
    await writeFile(file, first + rawLine(prefix - Buffer.byteLength(first)) + boundaryTitle
      + rawLine(256 * 1024 - Buffer.byteLength(boundaryTitle)));
    expect(await listed()).toMatchObject({ title: '边界标题' });

    const headTitle = `${titleRecord('custom-title', '头部标题')}\r\n`;
    const head = `${headTitle}${first}`;
    const boundaryAt = 500 * 1024;
    const fake = titleRecord('custom-title', '残行标题');
    await writeFile(file, `${head}${'x'.repeat(boundaryAt - Buffer.byteLength(head))}${fake}\r\n`
      + rawLine(256 * 1024 - Buffer.byteLength(`${fake}\r\n`)));
    expect(await listed()).toMatchObject({ title: '头部标题' });
  });

  it('leaves out a task whose first message exceeds the read limit', async () => {
    await put([screenshot(17 * MB), ...followUp()]);
    expect(await listed()).toBeUndefined();
  });

  const variants: Array<[string, Record<string, unknown>, string, 'internal' | 'hidden' | 'ran-by-cindy']> = [
    ['an sdk-cli task', { entrypoint: 'sdk-cli' }, PROMPT, 'internal'],
    ['an sdk-py task', { entrypoint: 'sdk-py' }, PROMPT, 'internal'],
    ['a daemon worker', { sessionKind: 'daemon-worker' }, PROMPT, 'internal'],
    ['an internal review', {}, '<channel source="local-review">check the diff</channel>', 'internal'],
    ['a side chain', { isSidechain: true }, PROMPT, 'hidden'],
    ['a task run by Cindy', {}, '<cindy-context>\nnote\n</cindy-context>', 'ran-by-cindy'],
  ];
  const marked = (extra: Record<string, unknown>, text: string, base64Bytes: number) =>
    JSON.stringify({ ...JSON.parse(record('user', [image(base64Bytes), { type: 'text', text }])), ...extra });

  it.each(variants)('does not list %s whose first message exceeds the read limit', async (_name, extra, text) => {
    await put([marked(extra, text, 33 * MB)]);
    expect(await listed()).toBeUndefined();
  });

  it.each(variants)('still classifies %s with a large first message under the limit', async (_name, extra, text, outcome) => {
    await put([marked(extra, text, 1_500_000)]);
    const result = await claudeAdapter.list({ homeDir: root, cindyUserDataDir: null });
    expect(result.internalCount).toBe(outcome === 'internal' ? 1 : 0);
    expect(result.sessions).toHaveLength(outcome === 'ran-by-cindy' ? 1 : 0);
    if (outcome === 'ran-by-cindy') expect(result.sessions[0]!.ranByCindy).toBe(true);
  });

  const later: Array<[string, string, 'cindy' | null]> = [
    ['a Cindy tool call', reply([{ type: 'tool_use', id: 't1', name: 'mcp__cindy_helper__call_tool', input: { args: 'a'.repeat(400_000) } }]), 'cindy'],
    ['a Cindy context block', record('user', [{ type: 'text', text: '<cindy-context>note</cindy-context>' }, image(400_000)]), 'cindy'],
    ['another screenshot', record('user', [image(400_000)]), null],
  ];

  it.each(later)('classifies a task whose large second message is %s', async (_name, second, hidden) => {
    const inProject = (line: string) => JSON.stringify({ ...JSON.parse(line), cwd: '/Users/demo/project', entrypoint: 'sdk-ts' });
    await put([inProject(screenshot(400_000)), inProject(second)]);
    const merged = mergeScannedSessions({
      settled: [{ adapter: claudeAdapter, result: await claudeAdapter.list({ homeDir: root, cindyUserDataDir: null }), error: null }],
      existing: { imported: new Set(), nativeDeleted: new Set() },
      env: { ...defaultClassifyEnv({ appDataDir: null, dialogueRoots: [] }), homeDir: root },
    });
    expect(merged.result.candidates.map((item) => item.hidden)).toEqual([hidden]);
  });

  it('does not take a snapshot with a nested message type for a message', async () => {
    await writeFile(file, `{"type":"file-history-snapshot","snapshot":{"type":"user","data":"${'A'.repeat(33 * MB)}"}}\n`);
    expect(await listed()).toBeUndefined();
  });

  it.each([1_500_000, 33 * MB])('does not resume from a side chain record of %i base64 bytes', async (bytes) => {
    await put([marked({ isSidechain: true }, PROMPT, bytes)]);
    const session: SourceSession = {
      source: 'claude', sourceSessionId: SESSION, title: PROMPT, cwd, createdAt: 0, updatedAt: 0,
      archived: false, sizeBytes: bytes, locator: JSON.stringify({ file }),
    };
    const native = await claudeAdapter.materialize!(session, { cindySessionId: 'x' });
    await expect(claudeAdapter.verify!(native!, session)).resolves.toMatchObject({ ok: false });
  });

  it.each([1_500_000, 33 * MB])('lists a first message of %i base64 bytes only after it has been written completely', async (bytes) => {
    const line = `${screenshot(bytes)}\n`;
    await writeFile(file, line.slice(0, -100));
    expect(await listed()).toBeUndefined();
    await appendFile(file, line.slice(-100));
    expect(Boolean(await listed())).toBe(bytes < 16 * MB);
  });

  it('keeps the first text prompt when a later message carries the large image', async () => {
    await put([record('user', 'start here'), reply([{ type: 'text', text: 'ok' }]), screenshot(1_500_000)]);
    const session = (await listed())!;
    expect(session).toMatchObject({ title: 'start here', cwd });
    expect((await read(session)).map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
  });

  it('takes the title from a large screenshot that follows small command records', async () => {
    const meta = JSON.stringify({ ...JSON.parse(record('user', 'Caveat: local command output follows')), isMeta: true });
    await put([meta, record('user', '<command-name>/model</command-name>'), record('user', '<local-command-stdout>Set model</local-command-stdout>'), screenshot(400_000), ...followUp()]);
    expect(await listed()).toMatchObject({ title: PROMPT, cwd });
  });

  it('tolerates a half-written last line after a large first message', async () => {
    await put([screenshot(1_500_000), reply([{ type: 'text', text: 'ok' }]), '{"type":"user","message":{"role":"user","con'], '');
    const session = (await listed())!;
    expect(session).toMatchObject({ title: PROMPT, cwd });
    expect((await read(session)).map((m) => m.role)).toEqual(['user', 'assistant']);
  });

  it.each(['', 'a', 'ab'])('keeps multibyte text intact across read boundaries (offset "%s")', async (pad) => {
    const text = pad + '中'.repeat(200_000);
    await put([record('user', text), ...followUp()]);
    const session = (await listed())!;
    expect(session.title).toBe(text.slice(0, 120));
    expect((await read(session))[0]!.content).toBe(text);
  });

  it('logs at most one warning when transcript tail reads fail with EIO and none for ENOENT', async () => {
    const second = '22222222-3333-4444-8555-666666666666';
    const secondFile = path.join(path.dirname(file), `${second}.jsonl`);
    await put([record('user', PROMPT), reply([{ type: 'text', text: 'x'.repeat(400_000) }])]);
    await writeFile(
      secondFile,
      [record('user', PROMPT, second), reply([{ type: 'text', text: 'x'.repeat(400_000) }], second)].join('\n') + '\n',
    );
    const failOpen = (code: string) => vi.spyOn(fsp, 'open').mockImplementation(async () => {
      throw Object.assign(new Error(`${code}: open '${file}'`), { code });
    });
    const eio = failOpen('EIO');
    try {
      const result = await claudeAdapter.list({ homeDir: root, cindyUserDataDir: null });
      expect(result.sessions.map((session) => [session.sourceSessionId, session.title])).toEqual(
        expect.arrayContaining([[SESSION, PROMPT], [second, PROMPT]]),
      );
      expect(loggerWarn).toHaveBeenCalledTimes(1);
      expect(loggerWarn).toHaveBeenCalledWith('failed to read Claude Code transcript tail', { code: 'EIO' });
      expect(JSON.stringify(loggerWarn.mock.calls)).not.toContain(root);
    } finally {
      eio.mockRestore();
    }
    loggerWarn.mockClear();
    const enoent = failOpen('ENOENT');
    try {
      await expect(listed()).resolves.toMatchObject({ title: PROMPT });
      expect(loggerWarn).not.toHaveBeenCalled();
    } finally {
      enoent.mockRestore();
    }
  });
});
