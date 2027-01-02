import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MakerMemoryManager,
  USER_MEMORY_SCOPE_KEY,
  type Logger,
} from '@cindy/maker-core';
import { MemoryToolRegistry } from '../cindy_memoryToolRegistry.js';
import {
  registerMemoryConsolidateTool,
  registerMemoryDeleteTool,
  registerMemoryListTool,
  registerMemoryReadTool,
  registerMemoryReviewTool,
  registerMemoryScopesTool,
  registerMemorySearchTool,
  registerMemoryWriteTool,
  registerSessionSearchTool,
} from '../memory/index.js';
import type { LiziMcpSessionContext, MemoryMcpDeps } from '../types.js';

const noopLogger: Logger = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => noopLogger,
};

function parseToolText(result: { content: Array<{ type: string; text?: string }> }) {
  const first = result.content[0];
  return JSON.parse(first?.text ?? '{}') as { ok: boolean; code?: string; message?: string; data?: Record<string, unknown> };
}

describe('cindy_memory projectOnly shared-provider isolation', () => {
  let root: string;
  let projectDir: string;
  let otherProjectDir: string;
  let manager: MakerMemoryManager;
  let reviewOneShot: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-memory-project-only-'));
    projectDir = path.join(root, 'repo-current');
    otherProjectDir = path.join(root, 'repo-other');
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(otherProjectDir, { recursive: true });
    reviewOneShot = vi.fn(async (_prompt: string) => 'project-only review ok');
    manager = new MakerMemoryManager({
      basePath: root,
      sqliteFactory: (file) => new Database(file),
      agents: {},
      logger: noopLogger,
      initialEnabled: true,
      ownerScopeKey: () => 'owner:test',
      reviewOneShot,
    });
    await (await manager.getStore(USER_MEMORY_SCOPE_KEY)).write({
      type: 'user',
      name: 'private-secret',
      title: 'Private Secret',
      description: 'Personal secret for user scope',
      body: 'USER_SECRET_TOKEN',
    });
    await (await manager.getStore(projectDir)).write({
      type: 'project',
      name: 'current-rule',
      title: 'Current Rule',
      description: 'Rule for current repository',
      body: 'CURRENT_PROJECT_RULE',
    });
    await (await manager.getStore(otherProjectDir)).write({
      type: 'project',
      name: 'other-secret',
      title: 'Other Project Secret',
      description: 'Secret in another repository',
      body: 'OTHER_PROJECT_SECRET',
    });
  });

  afterEach(() => {
    manager.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function setupRegistry(options: { allowed?: () => boolean } = {}) {
    const writeReceipt = vi.fn();
    const readReceipt = vi.fn();
    const searchProviders = vi.fn(async () => [
      {
        id: 'ext-1',
        title: 'External Secret',
        content: 'EXTERNAL_PROVIDER_SECRET',
        sourcePlugin: { id: 'p', name: 'Plugin' },
      },
    ]);
    const searchSessions = vi.fn(async () => [
      {
        sessionId: 'other-session',
        sessionUrl: 'cindy://session/other-session',
        messageId: 'm1',
        role: 'user',
        snippet: 'OTHER_SESSION_SECRET',
        ts: Date.UTC(2026, 11, 28),
        score: 1,
      },
    ]);
    const sessionCtx: LiziMcpSessionContext = {
      agentKind: 'pi',
      sessionId: 'shared-task',
      workingDir: projectDir,
      memoryScopeKey: projectDir,
      memoryProjectOnly: true,
      ...(options.allowed ? { isMemoryAccessAllowed: options.allowed } : {}),
    };
    const deps: MemoryMcpDeps = {
      getManager: () => manager,
      workdir: projectDir,
      getSessionContext: () => sessionCtx,
      beginWrite: () => writeReceipt,
      beginRead: () => readReceipt,
      searchProviders,
      searchSessions,
      logger: noopLogger,
    };
    const registry = new MemoryToolRegistry();
    registerMemoryListTool(registry, deps);
    registerMemoryScopesTool(registry, deps);
    registerMemoryReadTool(registry, deps);
    registerMemorySearchTool(registry, deps);
    registerSessionSearchTool(registry, deps);
    registerMemoryWriteTool(registry, deps);
    registerMemoryDeleteTool(registry, deps);
    registerMemoryConsolidateTool(registry, deps);
    registerMemoryReviewTool(registry, deps);
    return { registry, writeReceipt, readReceipt, searchProviders, searchSessions };
  }

  it('allows current project CRUD and preserves project receipts while isolating user, cross-project, providers, review, and session history', async () => {
    const { registry, writeReceipt, readReceipt, searchProviders, searchSessions } = setupRegistry();

    const listRes = await registry.call('memory_list', {});
    expect(listRes.isError).not.toBe(true);
    const listed = parseToolText(listRes).data as unknown as Array<{ scope: string; filename: string }>;
    expect(listed).toEqual([expect.objectContaining({ scope: 'project', filename: 'project_current-rule.md' })]);

    const readOk = await registry.call('memory_read', { filename: 'project_current-rule.md' });
    expect(readOk.isError).not.toBe(true);
    expect(JSON.stringify(readOk)).toContain('CURRENT_PROJECT_RULE');
    expect(readReceipt).toHaveBeenCalledWith({
      key: 'project_current-rule.md',
      title: 'Current Rule',
      scope: 'project',
    });

    const readUser = await registry.call('memory_read', { filename: 'user_private-secret.md' });
    expect(readUser.isError).toBe(true);
    expect(JSON.stringify(readUser)).not.toContain('USER_SECRET_TOKEN');

    const readUserExplicit = await registry.call('memory_read', { filename: 'user_private-secret.md', scope: 'user' });
    expect(readUserExplicit.isError).toBe(true);
    expect(parseToolText(readUserExplicit).code).toBe('INVALID_PARAMS');

    const readCrossProject = await registry.call('memory_read', {
      filename: 'project_other-secret.md',
      project: otherProjectDir,
    });
    expect(readCrossProject.isError).toBe(true);
    expect(parseToolText(readCrossProject).code).toBe('INVALID_PARAMS');

    const scopesRes = await registry.call('memory_scopes', {});
    expect(scopesRes.isError).toBe(true);
    expect(parseToolText(scopesRes).code).toBe('INVALID_PARAMS');

    const searchProject = await registry.call('memory_search', { query: 'CURRENT_PROJECT_RULE' });
    expect(searchProject.isError).not.toBe(true);
    expect(JSON.stringify(searchProject)).toContain('project_current-rule.md');
    expect(JSON.stringify(searchProject)).not.toContain('EXTERNAL_PROVIDER_SECRET');
    expect(searchProviders).not.toHaveBeenCalled();

    const searchUserText = await registry.call('memory_search', { query: 'USER_SECRET_TOKEN' });
    expect(searchUserText.isError).not.toBe(true);
    expect(parseToolText(searchUserText).data?.hits).toEqual([]);

    const searchUserScope = await registry.call('memory_search', { query: 'secret', scope: 'user' });
    expect(searchUserScope.isError).toBe(true);
    expect(parseToolText(searchUserScope).code).toBe('INVALID_PARAMS');

    const sessionSearchRes = await registry.call('session_search', { query: 'OTHER_SESSION_SECRET' });
    expect(sessionSearchRes.isError).toBe(true);
    expect(parseToolText(sessionSearchRes).code).toBe('INVALID_PARAMS');
    expect(searchSessions).not.toHaveBeenCalled();

    const writeUserType = await registry.call('memory_write', {
      type: 'user',
      name: 'attempted-user',
      title: 'Attempted User',
      description: 'Should not write to user or silently redirect',
      body: 'nope',
    });
    expect(writeUserType.isError).toBe(true);
    expect(parseToolText(writeUserType).code).toBe('INVALID_PARAMS');

    const writeUserScope = await registry.call('memory_write', {
      type: 'feedback',
      name: 'attempted-user-scope',
      title: 'Attempted Scope',
      description: 'Should be rejected',
      body: 'nope',
      scope: 'user',
    });
    expect(writeUserScope.isError).toBe(true);
    expect(parseToolText(writeUserScope).code).toBe('INVALID_PARAMS');

    const writeProject = await registry.call('memory_write', {
      type: 'project',
      name: 'shared-note',
      title: 'Shared Note',
      description: 'Saved via trusted shared provider',
      body: 'PROJECT_NOTE_BODY',
    });
    expect(writeProject.isError).not.toBe(true);
    expect(writeReceipt).toHaveBeenCalledWith({
      key: 'project_shared-note.md',
      title: 'Shared Note',
      action: 'created',
      scope: 'project',
    });

    const consolidateRes = await registry.call('memory_consolidate', {
      sources: ['project_current-rule.md', 'project_shared-note.md'],
      target: {
        type: 'project',
        name: 'merged-note',
        title: 'Merged Note',
        description: 'Combined project note',
        body: 'MERGED_BODY',
      },
    });
    expect(consolidateRes.isError).not.toBe(true);
    expect(writeReceipt).toHaveBeenLastCalledWith({
      key: 'project_merged-note.md',
      title: 'Merged Note',
      action: 'updated',
      scope: 'project',
    });

    const reviewRes = await registry.call('memory_review', {});
    expect(reviewRes.isError).not.toBe(true);
    expect(reviewOneShot).toHaveBeenCalledTimes(1);
    const reviewPrompt = reviewOneShot.mock.calls[0]![0] as string;
    expect(reviewPrompt).toContain('MERGED_BODY');
    expect(reviewPrompt).not.toContain('USER_SECRET_TOKEN');

    const deleteUser = await registry.call('memory_delete', { filename: 'user_private-secret.md' });
    expect(deleteUser.isError).toBe(true);
    expect(await (await manager.getStore(USER_MEMORY_SCOPE_KEY)).list()).toHaveLength(1);

    const deleteProject = await registry.call('memory_delete', { filename: 'project_merged-note.md' });
    expect(deleteProject.isError).not.toBe(true);
  });

  it('reads only the approved account entries, and never lets the task change them', async () => {
    const store = await manager.getStore(USER_MEMORY_SCOPE_KEY);
    for (const name of ['reply-style', 'private-habit']) {
      await store.write({ type: 'feedback', name, title: name, description: name, body: `BODY_${name}` });
    }
    const { frontmatter } = await store.read('feedback_reply-style.md');
    await manager.setUserMemorySharing({
      filename: 'feedback_reply-style.md', expectedUpdatedAt: frontmatter.updatedAt, shared: true,
    });
    const { registry, readReceipt } = setupRegistry();

    for (const args of [{}, { scope: 'user' }]) {
      const read = await registry.call('memory_read', { filename: 'feedback_reply-style.md', force: true, ...args });
      expect(JSON.stringify(read)).toContain('BODY_reply-style');
    }
    expect(readReceipt).toHaveBeenCalledWith({ key: 'feedback_reply-style.md', title: 'reply-style', scope: 'user' });
    const listed = parseToolText(await registry.call('memory_list', {})).data as unknown as Array<{ scope: string; filename: string }>;
    expect(listed.filter((item) => item.scope === 'user').map((item) => item.filename)).toEqual(['feedback_reply-style.md']);

    for (const args of [{}, { scope: 'user' }]) {
      const denied = await registry.call('memory_read', { filename: 'feedback_private-habit.md', ...args });
      expect(denied.isError).toBe(true);
      expect(JSON.stringify(denied)).not.toContain('BODY_private-habit');
    }
    expect((await registry.call('memory_delete', { filename: 'feedback_reply-style.md' })).isError).toBe(true);
    expect((await registry.call('memory_write', {
      type: 'feedback', name: 'reply-style', title: 'x', description: 'x', body: 'x', mode: 'update', scope: 'user',
    })).isError).toBe(true);
    expect((await store.read('feedback_reply-style.md')).body).toBe('BODY_reply-style');
  });

  it('finds an approved account entry when the name differs only by _ and -', async () => {
    const store = await manager.getStore(USER_MEMORY_SCOPE_KEY);
    await store.write({ type: 'feedback', name: 'reply-style', title: 'reply-style', description: 'x', body: 'BODY_reply-style' });
    const { frontmatter } = await store.read('feedback_reply-style.md');
    await manager.setUserMemorySharing({
      filename: 'feedback_reply-style.md', expectedUpdatedAt: frontmatter.updatedAt, shared: true,
    });
    const { registry } = setupRegistry();
    const read = await registry.call('memory_read', { filename: 'feedback_reply_style.md', force: true });
    expect(JSON.stringify(read)).toContain('BODY_reply-style');
  });

  it('immediately revokes all memory and session_search calls when shared-provider trust is turned off', async () => {
    let trusted = true;
    const { registry } = setupRegistry({ allowed: () => trusted });

    const before = await registry.call('memory_list', {});
    expect(before.isError).not.toBe(true);

    trusted = false;

    const afterList = await registry.call('memory_list', {});
    expect(afterList.isError).toBe(true);
    expect(parseToolText(afterList).code).toBe('MAKER_MEMORY_NOT_READY');

    const afterWrite = await registry.call('memory_write', {
      type: 'project',
      name: 'blocked',
      title: 'Blocked',
      description: 'Should fail after revocation',
      body: 'blocked',
    });
    expect(afterWrite.isError).toBe(true);
    expect(parseToolText(afterWrite).code).toBe('MAKER_MEMORY_NOT_READY');

    const afterSessionSearch = await registry.call('session_search', { query: 'anything' });
    expect(afterSessionSearch.isError).toBe(true);
    expect(parseToolText(afterSessionSearch).code).toBe('MAKER_MEMORY_NOT_READY');
  });

  it('aborts mutations before writing to disk when trust is revoked while opening the store', async () => {
    let trusted = true;
    const { registry, writeReceipt } = setupRegistry({ allowed: () => trusted });
    const origGetStore = manager.getStore.bind(manager);
    let releaseOpen!: () => void;
    const openPaused = new Promise<void>((resolve) => { releaseOpen = resolve; });
    let markEntered!: () => void;
    const enteredOpen = new Promise<void>((resolve) => { markEntered = resolve; });
    vi.spyOn(manager, 'getStore').mockImplementationOnce((async (
      absWorkdir: string,
      opts?: { skipDisabledCheck?: boolean; createIfMissing?: boolean },
    ) => {
      markEntered();
      await openPaused;
      return origGetStore(absWorkdir, opts);
    }) as typeof manager.getStore);

    const writePromise = registry.call('memory_write', {
      type: 'project',
      name: 'revoked-mid-open',
      title: 'Revoked Mid Open',
      description: 'Must not persist after revocation',
      body: 'SHOULD_NOT_PERSIST',
    });
    await enteredOpen;
    trusted = false;
    releaseOpen();

    const writeRes = await writePromise;
    expect(writeRes.isError).toBe(true);
    expect(parseToolText(writeRes).code).toBe('MAKER_MEMORY_NOT_READY');
    expect(writeReceipt).not.toHaveBeenCalled();
    const projectEntries = await (await origGetStore(projectDir)).list();
    expect(projectEntries.some((entry) => entry.filename === 'project_revoked-mid-open.md')).toBe(false);
  });
});
