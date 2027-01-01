import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { convertAll } from '../converter.js';
import { createCrossAgentOperations } from '../crossAgentOperationsCore.js';
import type { MigrationItem, MigrationStepEvent } from '../types.js';

let root: string;
const file = (name: string) => path.join(root, name);
const hooks = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'true' }] }] } });

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'convert-write-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

async function seed(name: string, data: string) {
  await fs.mkdir(path.dirname(file(name)), { recursive: true });
  await fs.writeFile(file(name), data);
}

function rules(): MigrationItem {
  return { kind: 'agents-md', id: 'next', direction: 'to-codex', label: 'next',
    source: file('CLAUDE.md'), target: file('AGENTS.md') };
}

const sources = {
  'agents-md': ['CLAUDE.md', '# Rules'],
  agents: ['.claude/agents/one.md', '---\nname: one\n---\nHello'],
  hooks: ['.claude/settings.json', hooks],
  mcp: ['.mcp.json', '{"mcpServers":{"one":{"command":"one"}}}'],
} as const;

for (const kind of ['agents-md', 'agents', 'hooks', 'mcp'] as const) {
  it.each(['hold', 'release', 'switch'])('%s after reading ' + kind + ' stops the whole issued plan before mkdir or write', async reason => {
    const [source, data] = sources[kind];
    await seed(source, data);
    const next = kind === 'agents-md' ? 'mcp' : 'agents-md';
    await seed(sources[next][0], sources[next][1]);
    if (kind === 'agents') await seed('.claude/agents/two.md', '---\nname: two\n---\nWorld');
    const steps: MigrationStepEvent[] = [];
    const operations = createCrossAgentOperations({ emitStep: (_, step) => steps.push(step) });
    const denied = new Error(reason);
    let held = false;
    let account = 'A';
    const lease = new AbortController();
    const call = {
      caller: 'doc',
      assertCurrent() {
        lease.signal.throwIfAborted();
        if (held || account !== 'A') throw denied;
      },
      assertDeliveryCurrent() {
        lease.signal.throwIfAborted();
        if (account !== 'A') throw denied;
      },
    };
    const { items } = await operations.detect(call, root, 'codex');
    const first = items.find(item => item.kind === kind)!;
    const second = items.find(item => item.kind === next)!;
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    const read = fs.readFile;
    vi.spyOn(fs, 'readFile').mockImplementation(async (...args: Parameters<typeof read>) => {
      const result = await read(...args);
      if (steps.length && args[0] === (first.subItems?.[0]?.sourcePath ?? file(source))) {
        if (reason === 'switch') account = 'B';
        else if (reason === 'release') lease.abort(denied);
        else held = true;
      }
      return result;
    });
    const mkdir = vi.spyOn(fs, 'mkdir');
    const write = vi.spyOn(fs, 'writeFile');
    const failure = await operations.convert(call, [first, second]).catch(error => error);
    expect(held || account === 'B' || lease.signal.aborted).toBe(true);
    expect(failure).toBe(denied);
    expect(mkdir).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect([first.target, second.target].some(existsSync)).toBe(false);
    expect(steps.map(step => step.status)).toEqual(['running']);
  });
}

it('a one-shot denial between mkdir and write is not converted to a sub-item failure', async () => {
  await seed('CLAUDE.md', 'later');
  const subItems = ['first', 'second'].map(name => ({
    name, sourcePath: file(name + '.md'), targetPath: file('agents/' + name + '.toml'),
  }));
  for (const sub of subItems) await fs.writeFile(sub.sourcePath, '---\nname: test\n---\nHello');
  const item: MigrationItem = { ...rules(), id: 'agents', kind: 'agents', subItems };
  const denial = Object.assign(new Error('retired'), { code: 'EEXIST' });
  const events: string[] = [];
  let rejected = false;
  await expect(convertAll([item, rules()], event => events.push(event.status), () => {
    if (!rejected && existsSync(file('agents'))) { rejected = true; throw denial; }
  })).rejects.toBe(denial);
  expect(await fs.readdir(file('agents'))).toEqual([]);
  expect(existsSync(file('AGENTS.md'))).toBe(false);
  expect(events).toEqual(['running']);
});

it.each(['new', 'existing'])('a revoked staged hook cannot publish over a %s config', async mode => {
  await seed('CLAUDE.md', 'later');
  await seed('.claude/settings.json', hooks);
  const dir = file('.codex');
  const target = file('.codex/hooks.json');
  if (mode === 'existing') await seed('.codex/hooks.json', '{}');
  const item: MigrationItem = { ...rules(), id: 'hooks:0', kind: 'hooks', source: file('.claude/hooks'), target };
  const denial = new Error('aborted');
  const write = fs.writeFile;
  let staged = false;
  vi.spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
    await write(...args);
    if (String(args[0]).endsWith('.tmp')) staged = true;
  });
  await expect(convertAll([item, rules()], () => {}, () => { if (staged) throw denial; })).rejects.toBe(denial);
  expect(await fs.readdir(dir)).toEqual(mode === 'existing' ? ['hooks.json'] : []);
  if (mode === 'existing') expect(await fs.readFile(target, 'utf8')).toBe('{}');
  expect(existsSync(file('AGENTS.md'))).toBe(false);
});

it('checks the lease again before the fallback copy after an unsupported link', async () => {
  await seed('.claude/settings.json', hooks);
  const item: MigrationItem = { ...rules(), id: 'hooks:0', kind: 'hooks', source: file('.claude/hooks'), target: file('.codex/hooks.json') };
  const link = vi.spyOn(fs, 'link').mockRejectedValueOnce(Object.assign(new Error(), { code: 'EPERM' }));
  const denial = new Error('retired');
  await expect(convertAll([item], () => {}, () => { if (link.mock.calls.length) throw denial; })).rejects.toBe(denial);
  expect(await fs.readdir(file('.codex'))).toEqual([]);
});

it('rechecks the caller between running and dispatch even for a skipped item', async () => {
  await seed('AGENTS.md', 'existing');
  const events: string[] = [];
  const denied = new Error('retired');
  const stat = vi.spyOn(fs, 'stat');
  await expect(convertAll([rules()], event => events.push(event.status), () => {
    if (events.length) throw denied;
  })).rejects.toBe(denied);
  expect(stat).not.toHaveBeenCalled();
  expect(events).toEqual(['running']);
});

it.each(['hold', 'legacy', 'retired'])('checks %s after the last committed file and before success delivery', async mode => {
  await seed('CLAUDE.md', 'rules');
  const events: string[] = [];
  const operations = createCrossAgentOperations({ emitStep: (_, step) => events.push(step.status) });
  const denied = new Error(mode);
  const call = {
    caller: 'doc',
    assertCurrent() { if (existsSync(file('AGENTS.md'))) throw denied; },
    assertDeliveryCurrent: mode === 'legacy' ? undefined : () => {
      if (mode === 'retired' && existsSync(file('AGENTS.md'))) throw denied;
    },
  };
  const { items } = await operations.detect(call, root, 'codex');
  const result = operations.convert(call, items);
  if (mode === 'hold') await expect(result).resolves.toMatchObject({ successCount: 1 });
  else await expect(result).rejects.toBe(denied);
  expect(events).toEqual(mode === 'hold' ? ['running', 'success'] : ['running']);
  expect(await fs.readFile(file('AGENTS.md'), 'utf8')).toBe('rules');
});

it.each(['to-codex', 'to-claude'] as const)('keeps the existing MCP config intact after mkdir (%s)', async direction => {
  const json = '.mcp.json';
  const toml = '.codex/config.toml';
  const target = direction === 'to-codex' ? toml : json;
  await seed(json, sources.mcp[1]);
  await seed(toml, '[mcp_servers.other]\ncommand = "other"');
  const before = await fs.readFile(file(target));
  const item: MigrationItem = { ...rules(), kind: 'mcp', direction, target: file(target),
    source: file(direction === 'to-codex' ? json : toml) };
  const mkdir = vi.spyOn(fs, 'mkdir');
  const denied = new Error('retired');
  await expect(convertAll([item], () => {}, () => { if (mkdir.mock.calls.length) throw denied; })).rejects.toBe(denied);
  expect(await fs.readFile(item.target)).toEqual(before);
});

it.each(['script', 'settings'])('stops reverse hooks after mkdir before copying the %s', async phase => {
  await seed('.codex/hooks.json', hooks);
  if (phase === 'script') await seed('.codex/hooks/run.sh', 'true');
  const item: MigrationItem = { ...rules(), kind: 'hooks', direction: 'to-claude',
    source: file('.codex/hooks.json'), target: file('.claude/settings.json') };
  const mkdir = vi.spyOn(fs, 'mkdir');
  const denied = new Error('retired');
  await expect(convertAll([item], () => {}, () => { if (mkdir.mock.calls.length) throw denied; })).rejects.toBe(denied);
  expect(existsSync(file('.claude/hooks/run.sh'))).toBe(false);
  expect(existsSync(item.target)).toBe(false);
});

it('checks authority after the last success event before delivering the summary', async () => {
  await seed('CLAUDE.md', 'rules');
  let active = true;
  const operations = createCrossAgentOperations({ emitStep(_, event) { if (event.status === 'success') active = false; } });
  const call = { caller: 'doc', assertCurrent() {}, assertDeliveryCurrent() { if (!active) throw new Error('retired'); } };
  const { items } = await operations.detect(call, root, 'codex');
  await expect(operations.convert(call, items)).rejects.toThrow('retired');
  expect(await fs.readFile(file('AGENTS.md'), 'utf8')).toBe('rules');
});
