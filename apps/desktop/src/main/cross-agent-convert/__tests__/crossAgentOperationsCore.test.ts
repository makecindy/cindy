import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { handlers, steps } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  steps: [] as unknown[],
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => Promise<unknown>) => handlers.set(channel, fn) },
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: (_channel: string, event: unknown) => steps.push(event) } }],
  },
}));
vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: (event: { trusted?: boolean }) => {
    if (!event.trusted) throw new Error('PERMISSION_DENIED');
  },
}));

import { registerCrossAgentConvertIpc } from '../ipc.js';
import { createCrossAgentOperations } from '../crossAgentOperationsCore.js';
import type { MigrationItem } from '../types.js';

let root: string;
let project: string;
let outside: string;
const trusted = { trusted: true, sender: { id: 7, isDestroyed: () => false } };
const untrusted = { trusted: false, sender: { id: 8, isDestroyed: () => false } };

const detect = (event: object, kind: 'claude-code' | 'codex') =>
  handlers.get('maker:cross-agent:detect')!(event, project, kind) as Promise<{ items: MigrationItem[] }>;
const convert = (event: object, items: unknown) => handlers.get('maker:cross-agent:convert')!(event, items);

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'cross-agent-core-'));
  project = path.join(root, 'workspace', 'project');
  outside = path.join(root, 'outside');
  await mkdir(project, { recursive: true });
  await mkdir(outside);
  handlers.clear();
  steps.length = 0;
  registerCrossAgentConvertIpc();
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('cross-agent conversion stays inside the detected project', () => {
  it('converts the plan that detection issued for this project', async () => {
    await writeFile(path.join(project, 'CLAUDE.md'), '# Rules\nUse Claude.\n');
    const { items } = await detect(trusted, 'codex');
    expect(items.map(item => item.kind)).toEqual(['agents-md']);
    await expect(convert(trusted, items)).resolves.toMatchObject({ total: 1, successCount: 1, failedCount: 0 });
    expect(existsSync(path.join(project, 'AGENTS.md'))).toBe(true);
  });

  it('writes nothing when a renderer points the target above the project', async () => {
    await writeFile(path.join(project, 'CLAUDE.md'), '# Rules\n');
    const [item] = (await detect(trusted, 'codex')).items;
    const escaped = { ...item, target: path.join(project, '..', '..', 'outside', 'AGENTS.md') };
    await expect(convert(trusted, [escaped])).rejects.toThrow('UNKNOWN_ITEMS');
    expect(await readdir(outside)).toEqual([]);
    expect(existsSync(path.join(project, 'AGENTS.md'))).toBe(false);
  });

  it('writes nothing through a project folder that links outside the project', async () => {
    await symlink(outside, path.join(project, '.codex'), 'dir');
    await writeFile(path.join(project, '.mcp.json'), JSON.stringify({ mcpServers: { docs: { command: 'docs-mcp' } } }));
    const { items } = await detect(trusted, 'codex');
    expect(items.map(item => item.target)).toEqual([path.join(project, '.codex', 'config.toml')]);
    await expect(convert(trusted, items)).resolves.toMatchObject({ total: 1, successCount: 0, failedCount: 1 });
    expect(await readdir(outside)).toEqual([]);
    expect(steps).toContainEqual({ itemId: 'mcp:0', status: 'failed', detail: '[OUTSIDE_PROJECT]' });
  });

  it('keeps conversion sources confined even when the destination is inside the project', async () => {
    const externalSource = path.join(outside, 'CLAUDE.md');
    await writeFile(externalSource, '# Outside rules\n');
    await symlink(externalSource, path.join(project, 'CLAUDE.md'), 'file');
    const { items } = await detect(trusted, 'codex');
    expect(items.map(item => item.kind)).toEqual(['agents-md']);
    await expect(convert(trusted, items)).resolves.toMatchObject({ total: 1, successCount: 0, failedCount: 1 });
    expect(existsSync(path.join(project, 'AGENTS.md'))).toBe(false);
  });

  it('refuses an untrusted renderer before any conversion', async () => {
    await writeFile(path.join(project, 'CLAUDE.md'), '# Rules\n');
    const { items } = await detect(trusted, 'codex');
    await expect(convert(untrusted, items)).rejects.toThrow('PERMISSION_DENIED');
    expect(existsSync(path.join(project, 'AGENTS.md'))).toBe(false);
    expect(steps).toEqual([]);
  });

  it('skips items that are no longer detected and does not convert another caller plan', async () => {
    await writeFile(path.join(project, 'CLAUDE.md'), '# Rules\n');
    const { items } = await detect(trusted, 'codex');
    await expect(convert({ ...trusted, sender: { id: 9, isDestroyed: () => false } }, items)).rejects.toThrow('UNKNOWN_ITEMS');
    await writeFile(path.join(project, 'AGENTS.md'), 'already here\n');
    await expect(convert(trusted, items)).resolves.toMatchObject({ total: 1, successCount: 0, skippedCount: 1 });
  });
});

it('bounds plan retention across callers and expires plans', async () => {
  const item: MigrationItem = {
    id: 'agents-md:0', kind: 'agents-md', direction: 'to-codex', label: 'rules',
    source: path.join(project, 'CLAUDE.md'), target: path.join(project, 'AGENTS.md'),
  };
  let now = 0;
  const operations = createCrossAgentOperations({
    emitStep: () => {}, now: () => now, detect: async () => ({ items: [item] }),
    convert: async items => ({ total: items.length, successCount: items.length, skippedCount: 0, failedCount: 0 }),
  });
  const caller = (index: number) => ({ caller: 'document:' + index, assertCurrent() {} });
  for (let index = 0; index <= 128; index++) await operations.detect(caller(index), project, 'codex');
  await expect(operations.convert(caller(0), [item])).rejects.toThrow('UNKNOWN_ITEMS');
  await expect(operations.convert(caller(128), [item])).resolves.toMatchObject({ successCount: 1 });
  now = 30 * 60_000;
  await expect(operations.convert(caller(128), [item])).rejects.toThrow('UNKNOWN_ITEMS');
});

it('rechecks the caller before returning a conversion summary even without step events', async () => {
  await writeFile(path.join(project, 'CLAUDE.md'), '# Rules\n');
  const finished = Promise.withResolvers<void>();
  const result = Promise.withResolvers<{ total: number; successCount: number; skippedCount: number; failedCount: number }>();
  let current = true;
  const operations = createCrossAgentOperations({
    emitStep: () => {},
    convert: async () => {
      finished.resolve();
      return result.promise;
    },
  });
  const caller = { caller: 'renderer:7', assertCurrent() { if (!current) throw new Error('OWNER_CHANGED'); } };
  const { items } = await operations.detect(caller, project, 'codex');
  expect(items).toHaveLength(1);
  const conversion = operations.convert(caller, items);
  const rejected = expect(conversion).rejects.toThrow('OWNER_CHANGED');
  await finished.promise;
  current = false;
  result.resolve({ total: 1, successCount: 1, skippedCount: 0, failedCount: 0 });
  await rejected;
});

it('allows converting files inside the filesystem root while rejecting the root itself', async () => {
  const realProject = await realpath(project);
  const fsRoot = path.parse(realProject).root;
  const sourceFile = path.join(realProject, 'CLAUDE.md');
  const targetFile = path.join(realProject, 'AGENTS.md');
  await writeFile(sourceFile, '# Rules\n');

  const validItem: MigrationItem = {
    id: 'agents-md:root-child',
    kind: 'agents-md',
    direction: 'to-codex',
    label: 'rules',
    source: sourceFile,
    target: targetFile,
  };
  const rootTargetItem: MigrationItem = {
    id: 'agents-md:root-self',
    kind: 'agents-md',
    direction: 'to-codex',
    label: 'root',
    source: sourceFile,
    target: fsRoot,
  };
  const emitted: unknown[] = [];
  const operations = createCrossAgentOperations({
    emitStep: (_caller, event) => emitted.push(event),
    detect: async () => ({ items: [validItem, rootTargetItem] }),
    convert: async (accepted) => ({
      total: accepted.length,
      successCount: accepted.length,
      skippedCount: 0,
      failedCount: 0,
    }),
  });
  const caller = { caller: 'renderer:root', assertCurrent() {} };
  await operations.detect(caller, fsRoot, 'codex');

  await expect(operations.convert(caller, [validItem, rootTargetItem])).resolves.toEqual({
    total: 2,
    successCount: 1,
    skippedCount: 0,
    failedCount: 1,
  });
  expect(emitted).toContainEqual({
    itemId: rootTargetItem.id,
    status: 'failed',
    detail: '[OUTSIDE_PROJECT]',
  });
});
