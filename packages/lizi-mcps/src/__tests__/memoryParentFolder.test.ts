import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { MakerMemoryManager, USER_MEMORY_SCOPE_KEY, type Logger } from '@cindy/maker-core';

import { MemoryToolRegistry } from '../cindy_memoryToolRegistry.js';
import {
  registerMemoryDeleteTool, registerMemoryListTool, registerMemoryReadTool,
  registerMemorySearchTool, registerMemoryWriteTool,
} from '../memory/index.js';
import type { MemoryMcpDeps } from '../types.js';

const logger: Logger = {
  trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {},
  child: () => logger,
};
let root: string;
let folder: string;
let repo: string;
let manager: MakerMemoryManager;
let registry: MemoryToolRegistry;
const receipts: unknown[] = [];

const call = async (name: string, args: Record<string, unknown>) => {
  const result = await registry.call(name, args);
  const first = result.content[0] as { text?: string };
  return { failed: result.isError === true, ...(JSON.parse(first.text ?? '{}') as { code?: string; data?: any }) };
};
const entry = (name: string, body: string) => ({ type: 'feedback' as const, name, title: name, description: name, body });

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-memory-parent-'));
  folder = path.join(root, 'game');
  repo = path.join(folder, 'client');
  fs.mkdirSync(repo, { recursive: true });
  manager = new MakerMemoryManager({
    basePath: root, sqliteFactory: (file) => new Database(file), agents: {}, logger, initialEnabled: true,
  });
  await (await manager.getStore(folder)).write(entry('icon-quality', 'orbs need a bright rim'));
  await (await manager.getStore(repo)).write(entry('branch-names', 'orbs branch naming'));
  receipts.length = 0;
  const deps: MemoryMcpDeps = {
    getManager: () => manager,
    workdir: repo,
    getSessionContext: () => ({ agentKind: 'pi', sessionId: 't', workingDir: repo, memoryScopeKey: repo }),
    beginRead: () => (receipt) => { receipts.push(receipt); },
  };
  registry = new MemoryToolRegistry();
  for (const register of [
    registerMemoryListTool, registerMemoryReadTool, registerMemorySearchTool, registerMemoryWriteTool, registerMemoryDeleteTool,
  ]) register(registry, deps);
});
afterEach(() => {
  manager.dispose();
  fs.rmSync(root, { recursive: true, force: true });
});

it('finds the containing folder’s memories by list, read and search', async () => {
  expect((await call('memory_list', {})).data.map((item: any) => `${item.scope}:${item.filename}`))
    .toEqual(['project:feedback_branch-names.md', 'parent:feedback_icon-quality.md']);
  expect((await call('memory_read', { filename: 'feedback_icon-quality.md' })).data).toMatchObject({ scope: 'parent', body: 'orbs need a bright rim' });
  expect(receipts).toEqual([{ key: 'feedback_icon-quality.md', title: 'icon-quality' }]);
  expect((await call('memory_search', { query: 'orbs' })).data.hits.map((hit: any) => hit.scope).sort()).toEqual(['parent', 'project']);
  expect((await call('memory_search', { query: 'orbs', scope: 'parent' })).data.hits).toHaveLength(1);
});

it('prefers the project’s own entry when both hold the same name', async () => {
  await (await manager.getStore(repo)).write(entry('icon-quality', 'own rule'));
  expect((await call('memory_read', { filename: 'feedback_icon-quality.md' })).data).toMatchObject({ scope: 'project', body: 'own rule' });
  expect((await call('memory_read', { filename: 'feedback_icon-quality.md', scope: 'parent' })).data).toMatchObject({ scope: 'parent' });
});

it('covers every containing folder, and the nearer one wins on the same name', async () => {
  const inner = path.join(folder, 'clients', 'ios');
  fs.mkdirSync(inner, { recursive: true });
  const nested = new MemoryToolRegistry();
  for (const register of [registerMemoryListTool, registerMemoryReadTool, registerMemorySearchTool]) {
    register(nested, {
      getManager: () => manager,
      workdir: inner,
      getSessionContext: () => ({ agentKind: 'pi', sessionId: 'n', workingDir: inner, memoryScopeKey: inner }),
    });
  }
  const read = async (name: string, args: Record<string, unknown>) =>
    JSON.parse(((await nested.call(name, args)).content[0] as { text: string }).text).data;
  await (await manager.getStore(path.dirname(inner))).write(entry('signing', 'orbs signing'));
  expect((await read('memory_list', {})).map((item: any) => item.filename)).toEqual(['feedback_signing.md', 'feedback_icon-quality.md']);
  expect((await read('memory_read', { filename: 'feedback_icon-quality.md' })).body).toBe('orbs need a bright rim');
  expect((await read('memory_search', { query: 'orbs', scope: 'parent' })).hits).toHaveLength(2);
  await (await manager.getStore(path.dirname(inner))).write(entry('icon-quality', 'nearer rule'));
  expect((await read('memory_read', { filename: 'feedback_icon-quality.md' })).body).toBe('nearer rule');
  expect((await read('memory_list', {})).filter((item: any) => item.filename === 'feedback_icon-quality.md')).toHaveLength(1);
  expect((await read('memory_search', { query: 'bright rim' })).hits).toHaveLength(0);
  expect((await read('memory_search', { query: 'nearer rule', scope: 'parent' })).hits.map((hit: any) => hit.filename)).toEqual(['feedback_icon-quality.md']);
});

it('filters shadowed outer entries before limiting, ignores project shadowing for scope parent, and treats _ and - alike', async () => {
  const outer = await manager.getStore(folder);
  for (let i = 0; i < 12; i += 1) await outer.write(entry(`rim-${i}`, `orbs rim rule ${i} orbs orbs`));
  await outer.write(entry('rim-unique', 'orbs'));
  for (let i = 0; i < 12; i += 1) await (await manager.getStore(repo)).write(entry(`rim_${i}`, `project rim ${i}`));
  const search = async (args: Record<string, unknown>) => (await call('memory_search', args)).data.hits.map((hit: any) => hit.filename);
  const all = await search({ query: 'orbs', limit: 50 });
  expect(all).toContain('feedback_rim-unique.md');
  for (let i = 0; i < 12; i += 1) expect(all).not.toContain(`feedback_rim-${i}.md`);
  expect(await search({ query: 'orbs', scope: 'parent', limit: 50 })).toContain('feedback_rim-3.md');
  const listed = (await call('memory_list', {})).data.filter((item: any) => item.scope === 'parent').map((item: any) => item.filename);
  expect(listed).toContain('feedback_rim-unique.md');
  expect(listed).not.toContain('feedback_rim-3.md');
});

it('keeps a parent hit when the caller limit is small, and does not read a parent entry hidden by an ambiguous project name', async () => {
  const outer = await manager.getStore(folder);
  await outer.write(entry('hidden-rule', 'orbs hidden'));
  await outer.write(entry('visible-rule', 'orbs visible'));
  const hits = (await call('memory_search', { query: 'orbs', scope: 'parent', limit: 1 })).data.hits;
  expect(hits).toHaveLength(1);
  await outer.write(entry('a_b_c', 'parent abc'));
  const project = await manager.getStore(repo);
  await project.write(entry('a-b_c', 'project one'));
  await project.write(entry('a_b-c', 'project two'));
  expect((await call('memory_read', { filename: 'feedback_a-b-c.md' })).failed).toBe(true);
});

it('does not change the containing folder’s memories from the repository', async () => {
  expect((await call('memory_delete', { filename: 'feedback_icon-quality.md' })).failed).toBe(true);
  expect((await call('memory_write', { ...entry('icon-quality', 'changed'), mode: 'update' })).failed).toBe(true);
  expect((await (await manager.getStore(folder)).read('feedback_icon-quality.md')).body).toBe('orbs need a bright rim');
});

it('asks for a mechanism only when a saved correction is repeated', async () => {
  const again = await call('memory_write', { ...entry('branch-names', 'again'), mode: 'update', correctedAgain: true });
  expect(again.data.nextStep).toContain('Do not make that change until the user agrees');
  expect((await call('memory_write', { ...entry('branch-names', 'edit'), mode: 'update' })).data.nextStep).toBeUndefined();
  expect((await call('memory_write', { ...entry('fresh', 'first time'), correctedAgain: true })).data.nextStep).toBeUndefined();
  expect((await (await manager.getStore(repo)).read('feedback_branch-names.md')).body).toBe('edit');
  expect(await (await manager.getStore(USER_MEMORY_SCOPE_KEY)).list()).toEqual([]);
});
