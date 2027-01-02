import { it, expect, vi } from 'vitest';
import { MemoryError } from '@cindy/maker-core';
import { MemoryToolRegistry } from '../cindy_memoryToolRegistry.js';
import { registerMemoryReadTool } from '../memory/read.js';
import { registerMemoryWriteTool } from '../memory/write.js';
import { registerMemoryConsolidateTool } from '../memory/consolidate.js';
import type { MemoryMcpDeps } from '../types.js';
it('captures ownership before storage, emits only successful write and consolidate receipts', async () => {
  const receipt = vi.fn(),
    write = vi.fn(async () => ({ ok: true, filename: 'feedback_test.md' }));
  const context = { sessionId: 'origin', memoryScopeKey: 'bot:test', workingDir: '/unused' };
  const beginWrite = vi.fn(() => receipt);
  const store = {
    write, consolidate: write,
    read: async (filename: string) => ({ filename, frontmatter: { updatedAt: '2026-01-01T00:00:00Z' } }),
    resolveFilename: async () => 'feedback_test.md',
  };
  const deps = {
    beginWrite,
    workdir: '/unused',
    getSessionContext: () => context,
    getManager: () => ({
      isEnabled: () => true,
      getStore: async () => store,
      memoryScopesFor: (scopeKey: string) => ({ user: null, project: scopeKey }),
    }),
  } as unknown as MemoryMcpDeps;
  const registry = new MemoryToolRegistry();
  registerMemoryWriteTool(registry, deps);
  registerMemoryConsolidateTool(registry, deps);
  const args = {
    type: 'feedback',
    name: 'test',
    title: 'Preference',
    description: 'A stable preference',
    body: 'Details',
  };
  expect((await registry.call('memory_write', args)).isError).not.toBe(true);
  expect(beginWrite).toHaveBeenCalledWith(context);
  expect(beginWrite.mock.invocationCallOrder[0]).toBeLessThan(write.mock.invocationCallOrder[0]);
  expect(receipt).toHaveBeenLastCalledWith({
    key: 'feedback_test.md',
    title: 'Preference',
    action: 'created',
  });
  await registry.call('memory_consolidate', { sources: ['feedback_old.md'], target: args });
  expect(receipt).toHaveBeenLastCalledWith({
    key: 'feedback_test.md',
    title: 'Preference',
    action: 'updated',
  });
  write.mockRejectedValueOnce(new Error('write failed'));
  receipt.mockClear();
  expect((await registry.call('memory_write', { ...args, mode: 'update' })).isError).toBe(true);
  expect(receipt).not.toHaveBeenCalled();
});

it('emits a receipt for a write to another project, without claiming it is the task\'s own project', async () => {
  const receipt = vi.fn();
  const beginWrite = vi.fn(() => receipt);
  const makeStore = (source: string) => ({
    write: async () => ({ ok: true, filename: 'feedback_test.md' }),
    consolidate: async () => ({ ok: true, filename: 'feedback_test.md', deletedSources: [source] }),
    read: async (filename: string) => {
      if (filename !== source) throw new MemoryError('not-found', filename);
      return { filename, frontmatter: { updatedAt: '2026-01-01T00:00:00Z' } };
    },
    list: async () => [],
    resolveFilename: async () => 'feedback_test.md',
  });
  const account = makeStore('feedback_account.md');
  const project = makeStore('feedback_project.md');
  const deps = {
    beginWrite,
    workdir: '/task',
    getSessionContext: () => ({ sessionId: 'origin', workingDir: '/task', memoryScopeKey: '/task' }),
    getManager: () => ({
      isEnabled: () => true,
      getStore: async (key: string) => key === 'user:account' ? account : project,
      memoryScopesFor: (scopeKey: string) => ({ user: 'user:account', project: scopeKey }),
      listScopes: async () => [{ scopeKey: '/other', kind: 'project', count: 1 }],
    }),
  } as unknown as MemoryMcpDeps;
  const registry = new MemoryToolRegistry();
  registerMemoryWriteTool(registry, deps);
  registerMemoryConsolidateTool(registry, deps);
  const args = { type: 'feedback', name: 'test', title: 'Preference', description: 'A stable preference', body: 'Details' };

  expect((await registry.call('memory_write', { ...args, project: '/other' })).isError).not.toBe(true);
  expect((await registry.call('memory_consolidate', { sources: ['feedback_project.md'], target: args, scope: 'project', project: '/other' })).isError).not.toBe(true);
  expect((await registry.call('memory_consolidate', { sources: ['feedback_account.md'], target: args, scope: 'user', project: '/other' })).isError).not.toBe(true);
  expect((await registry.call('memory_write', args)).isError).not.toBe(true);

  expect(receipt.mock.calls.map(([sent]) => sent)).toEqual([
    { key: 'feedback_test.md', title: 'Preference', action: 'created' },
    { key: 'feedback_test.md', title: 'Preference', action: 'updated' },
    { key: 'feedback_test.md', title: 'Preference', action: 'updated', scope: 'user' },
    { key: 'feedback_test.md', title: 'Preference', action: 'created', scope: 'project' },
  ]);
});

it('captures read receipt ownership before storage, emits for full and unchanged reads, and skips digest/errors/other-project scope', async () => {
  const onRead = vi.fn();
  const beginRead = vi.fn(() => onRead);
  const records: Record<string, { filename: string; frontmatter: { type: string; title: string; description: string; updatedAt: string }; body: string; sizeBytes: number }> = {
    'user_pref.md': {
      filename: 'user_pref.md',
      frontmatter: { type: 'user', title: 'Global Pref', description: 'desc', updatedAt: '2026-12-06T00:00:00.000Z' },
      body: 'Body',
      sizeBytes: 64,
    },
    'project_rule.md': {
      filename: 'project_rule.md',
      frontmatter: { type: 'project', title: 'Repo Rule', description: 'desc', updatedAt: '2026-12-06T00:00:00.000Z' },
      body: 'Body',
      sizeBytes: 64,
    },
    'digest_old.md': {
      filename: 'digest_old.md',
      frontmatter: { type: 'digest', title: 'Old Digest', description: 'desc', updatedAt: '2026-12-06T00:00:00.000Z' },
      body: 'Body',
      sizeBytes: 64,
    },
  };
  const makeStore = (held: string[]) => ({
    resolveFilename: async (name: string) => (held.includes(name) ? name : null),
    read: vi.fn(async (name: string) => {
      if (!held.includes(name)) throw new MemoryError('not-found', `missing: ${name}`);
      return records[name];
    }),
  });
  const userStore = makeStore(['user_pref.md']);
  const projectStore = makeStore(['project_rule.md', 'digest_old.md']);
  const otherStore = makeStore(['project_rule.md']);
  const context = { sessionId: 'origin', sessionInstanceId: 'inst-1', workingDir: '/task', memoryScopeKey: '/task' };
  const deps = {
    beginRead,
    workdir: '/task',
    getSessionContext: () => context,
    getManager: () => ({
      isEnabled: () => true,
      currentOwnerScopeKey: () => 'owner-1',
      getStore: async (scopeKey: string) =>
        scopeKey === 'user:account' ? userStore : scopeKey === '/other' ? otherStore : projectStore,
      memoryScopesFor: (scopeKey: string) => ({ user: 'user:account', project: scopeKey }),
      listScopes: async () => [{ scopeKey: '/other', kind: 'project', count: 1 }],
      findParentScopes: async () => [],
    }),
  } as unknown as MemoryMcpDeps;
  const registry = new MemoryToolRegistry();
  registerMemoryReadTool(registry, deps);

  expect((await registry.call('memory_read', { filename: 'user_pref.md' })).isError).not.toBe(true);
  expect(beginRead).toHaveBeenCalledWith(context);
  expect(beginRead.mock.invocationCallOrder[0]).toBeLessThan(userStore.read.mock.invocationCallOrder[0]);
  expect((await registry.call('memory_read', { filename: 'user_pref.md' })).isError).not.toBe(true);
  expect((await registry.call('memory_read', { filename: 'project_rule.md' })).isError).not.toBe(true);
  expect((await registry.call('memory_read', { filename: 'project_rule.md', scope: 'project', project: '/other' })).isError).not.toBe(true);
  expect((await registry.call('memory_read', { filename: 'digest_old.md' })).isError).not.toBe(true);
  expect((await registry.call('memory_read', { filename: 'missing.md' })).isError).toBe(true);

  expect(onRead.mock.calls.map(([sent]) => sent)).toEqual([
    { key: 'user_pref.md', title: 'Global Pref', scope: 'user' },
    { key: 'user_pref.md', title: 'Global Pref', scope: 'user' },
    { key: 'project_rule.md', title: 'Repo Rule', scope: 'project' },
    { key: 'project_rule.md', title: 'Repo Rule' },
  ]);
});
