import { promises as fs } from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TestDirectoryTemplate } from '../../test/vitest/testDirectoryTemplate';
import { createShadowSavepoint } from '../git-snapshot/gitSnapshotService';
import { listPathsHiddenFromSnapshot } from '../git-snapshot/snapshotIgnoreRules';
import type { DbClient } from '../localDb/client/DbClient';
import { clearCurrentDbClient, setCurrentDbClient } from '../localDb/client/current';
import { messages, sessions } from '../localDb/schema';
import { commitRewindAtMessage, previewRewindAtMessage } from '../maker-orchestration/rewind.desktop';
import { gitExec } from '../worktree/gitExec';

const REAL_GIT_TEST_TIMEOUT_MS = process.platform === 'win32' ? 60_000 : 20_000;

const { commitRewindFilesMock, detectCwdMock, failingGitCommand } = vi.hoisted(() => ({
  commitRewindFilesMock: vi.fn(),
  detectCwdMock: vi.fn(),
  failingGitCommand: { name: undefined as string | undefined, onFail: async () => {} },
}));

let repoPath: string;

vi.mock('../device-link/index.js', () => ({
  remoteBackgroundInvoke: () => { throw new Error('unexpected remote invocation in local rewind'); },
}));

vi.mock('../maker-host/index.js', () => ({
  getMaker: () => ({
    getSession: () => ({
      agentKind: 'codex',
      sdkSessionId: 'codex-thread',
      workDir: repoPath,
      remoteHostId: null,
      isTurnRunning: () => false,
      commitRewindFiles: commitRewindFilesMock,
    }),
    getSessionMeta: async () => ({ sdkSessionId: 'codex-thread' }),
  }),
}));

vi.mock('../git-context/prRefsStore.js', () => ({ recomputePrRefsForSession: vi.fn(async () => undefined) }));

vi.mock('../worktree/WorktreeManager.js', () => ({ detectCwd: detectCwdMock }));

vi.mock('../messagePersistBroadcaster.desktop.js', () => ({ setLastAssistantTranscriptUuid: vi.fn() }));

vi.mock('../worktree/gitExec', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../worktree/gitExec')>();
  return {
    ...actual,
    gitExec: async (...args: Parameters<typeof actual.gitExec>) => {
      if (failingGitCommand.name && args[0].includes(failingGitCommand.name)) {
        await failingGitCommand.onFail();
        throw new actual.GitExecError({ args: args[0], exitCode: 128, stdout: '', stderr: 'injected failure' });
      }
      return actual.gitExec(...args);
    },
  };
});

const repoTemplate = new TestDirectoryTemplate('cindy-rewind-ignored-', async (dir) => {
  await gitExec(['init'], dir);
  await gitExec(['config', 'user.email', 'test@example.org'], dir);
  await gitExec(['config', 'user.name', 'Fixture'], dir);
  await gitExec(['config', 'commit.gpgsign', 'false'], dir);
  await gitExec(['config', 'core.autocrlf', 'false'], dir);
  await fs.writeFile(path.join(dir, '.git', 'empty-excludes'), '');
});

let sqlite: Database.Database;
let client: DbClient;

const git = (...args: string[]) => gitExec(args, repoPath);
const read = (file: string) => fs.readFile(path.join(repoPath, file), 'utf8');
const remove = (file: string) => fs.rm(path.join(repoPath, file), { recursive: true });
const temporaryRefs = async () =>
  (await git('for-each-ref', '--format=%(refname)', 'refs/cindy')).stdout
    .split('\n').filter((ref) => ref && !ref.startsWith('refs/cindy/savepoints/')).join();
const rewind = () => commitRewindAtMessage('sess-1', 'm1');
const preview = () => previewRewindAtMessage('sess-1', 'm1');

async function write(file: string, content: string): Promise<void> {
  const target = path.join(repoPath, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content);
}

async function exists(file: string): Promise<boolean> {
  return fs.lstat(path.join(repoPath, file)).then(() => true, () => false);
}

async function commitAll(): Promise<void> {
  await git('add', '-A');
  await git('commit', '--no-gpg-sign', '-m', 'commit');
}

async function runTurn(edit: () => Promise<void>): Promise<void> {
  const save = async (kind: 'turn-start' | 'after-edit', baselineCommit?: string) => {
    const { commit } = await createShadowSavepoint(repoPath, {
      sessionId: 'sess-1',
      label: kind,
      meta: { kind, anchor: 'm1', ...(baselineCommit ? { baselineCommit } : {}) },
    });
    if (!commit) throw new Error(`missing ${kind} savepoint`);
    return commit;
  };
  const baseline = await save('turn-start');
  await edit();
  await save('after-edit', baseline);
}

beforeEach(async () => {
  repoPath = await fs.realpath(await repoTemplate.createCopy());
  await git('config', 'core.excludesFile', path.join(repoPath, '.git', 'empty-excludes'));
  failingGitCommand.name = undefined;
  failingGitCommand.onFail = async () => {};
  commitRewindFilesMock.mockReset().mockResolvedValue({ sdkSessionId: 'fresh-thread' });
  detectCwdMock.mockReset().mockResolvedValue({
    gitInstalled: true, isGitRepo: true, repoRoot: repoPath, isInsideWorktree: false,
  });

  sqlite = new Database(':memory:');
  for (const table of [sessions, messages]) {
    const { name, columns } = getTableConfig(table);
    sqlite.exec(`CREATE TABLE "${name}" (${columns.map((c) => `"${c.name}" ${c.getSQLType()}`).join(', ')})`);
  }
  client = {
    drizzle: drizzle(sqlite),
    tx: vi.fn(async () => []),
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []) =>
      sqlite.prepare(sql).get(...params) as T | undefined,
  } as unknown as DbClient;
  setCurrentDbClient(client, 'test-user');
  client.drizzle.insert(sessions).values({
    id: 'sess-1', title: 'demo', status: 'active', workingDir: repoPath, model: 'gpt-5.4',
    agentKind: 'codex', sdkSessionId: 'codex-thread', createdAt: 1, updatedAt: 1,
  }).run();
  client.drizzle.insert(messages).values({
    id: 'm1', clientId: 'm1', sessionId: 'sess-1', role: 'user', content: '"hi"', createdAt: 100,
  }).run();
});

afterEach(async () => {
  clearCurrentDbClient(client);
  sqlite.close();
  await fs.rm(repoPath, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

afterAll(() => repoTemplate.dispose());

describe('rewinding a turn that changed ignore rules', () => {
  it('keeps a file that was ignored before the turn and still deletes files the turn created', async () => {
    await write('.gitignore', 'data.json\n');
    await commitAll();
    await write('data.json', 'user data');
    await runTurn(async () => {
      await write('.gitignore', '');
      await write('src/new.ts', 'new');
    });

    expect((await preview()).filesChanged?.sort()).toEqual(['.gitignore', 'src/new.ts']);
    await rewind();

    expect(await read('data.json')).toBe('user data');
    expect(await read('.gitignore')).toBe('data.json\n');
    expect(await exists('src')).toBe(false);
    expect(await temporaryRefs()).toBe('');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('brings back the exact files when the conversation rewind fails after the turn ignored one', async () => {
    await write('app.txt', 'base');
    await commitAll();
    await write('data.json', 'user data');
    await write('old.log', 'before the turn');
    await runTurn(async () => {
      await write('app.txt', 'edited');
      await write('.gitignore', 'data.json\n*.log\n');
      await write('data.json', 'newer user data');
      await remove('old.log');
    });
    commitRewindFilesMock.mockImplementation(async () => {
      expect(await read('app.txt')).toBe('base');
      expect(await read('data.json')).toBe('user data');
      expect(await read('old.log')).toBe('before the turn');
      await git('gc', '--prune=now', '--quiet');
      throw new Error('thread rollback failed');
    });

    await expect(rewind()).rejects.toThrow('thread rollback failed');

    expect(await read('data.json')).toBe('newer user data');
    expect(await read('app.txt')).toBe('edited');
    expect(await read('.gitignore')).toBe('data.json\n*.log\n');
    expect(await exists('old.log')).toBe(false);
    expect(await temporaryRefs()).toBe('');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('uses the rules of nested .gitignore files as they were before the turn', async () => {
    await write('pkg/.gitignore', '*.db\n!public.db\n');
    await write('other/readme.md', 'readme');
    await commitAll();
    await write('pkg/cache/local.db', 'user data');
    await runTurn(async () => {
      await remove('pkg/.gitignore');
      await write('pkg/public.db', 'new');
      await write('other/new.db', 'new');
      await write('other/.gitignore', '*.tmp\n');
    });

    expect((await preview()).filesChanged?.sort())
      .toEqual(['other/.gitignore', 'other/new.db', 'pkg/.gitignore', 'pkg/public.db']);
    await rewind();

    expect(await read('pkg/cache/local.db')).toBe('user data');
    expect(await read('pkg/.gitignore')).toBe('*.db\n!public.db\n');
    expect(await exists('pkg/public.db')).toBe(false);
    expect(await exists('other/new.db')).toBe(false);
    expect(await exists('other/.gitignore')).toBe(false);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it.each([
    ['git mv', () => git('mv', 'config.json', 'config.example.json')],
    ['git rm --cached', () => git('rm', '--cached', 'config.json')],
  ])('keeps a local file that took the place of one untracked with %s', async (_name, untrack) => {
    await write('config.json', 'shared');
    await commitAll();
    await untrack();
    await write('config.json', 'local');
    await write('.gitignore', 'config.json\n');
    await runTurn(() => write('.gitignore', ''));

    await rewind();

    expect(await read('config.json')).toBe('local');
    expect(await read('.gitignore')).toBe('config.json\n');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it.each([
    ['edits other files', async () => {}],
    ['commits an ignored file', async () => {
      await git('add', '-f', '.venv/lib.py');
      await git('commit', '--no-gpg-sign', '-m', 'commit');
    }],
  ])('keeps files hidden by a self-ignored .gitignore when the turn %s', async (_name, edit) => {
    await write('app.py', 'base');
    await commitAll();
    await write('.venv/.gitignore', '*\n');
    await write('.venv/lib.py', 'user data');
    await runTurn(async () => {
      await write('app.py', 'edited');
      await edit();
    });

    expect((await preview()).filesChanged).toEqual(['app.py']);
    await rewind();

    expect(await read('app.py')).toBe('base');
    expect(await read('.venv/lib.py')).toBe('user data');
    expect(await read('.venv/.gitignore')).toBe('*\n');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it.each([
    ['one new .gitignore', { '.gitignore': 'notes.txt\n' }],
    ['new .gitignore files that hide each other', { '.gitignore': 'pkg/.gitignore\n', 'pkg/.gitignore': 'notes.txt\n' }],
  ])('still deletes a file from the turn that was hidden afterwards by %s', async (_name, rules) => {
    await write('app.py', 'base');
    await commitAll();
    await runTurn(() => write('pkg/notes.txt', 'new'));
    for (const [file, content] of Object.entries(rules)) await write(file, content);

    expect((await preview()).filesChanged).toEqual(['pkg/notes.txt']);
    await rewind();

    expect(await exists('pkg/notes.txt')).toBe(false);
    for (const [file, content] of Object.entries(rules)) expect(await read(file)).toBe(content);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('does not read rules outside the repository through a linked directory', async () => {
    await write('app.py', 'base');
    await commitAll();
    await write('.git/outside/.gitignore', '*\n');
    await fs.symlink(path.join(repoPath, '.git', 'outside'), path.join(repoPath, 'pkg'), 'junction');

    expect([...await listPathsHiddenFromSnapshot(repoPath, 'HEAD', ['pkg/notes.txt'])]).toEqual([]);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it.each(['info/exclude', 'global', 'relative global'])('honours %s rules overridden during the turn', async (source) => {
    await write('readme.md', 'readme');
    if (source === 'relative global') {
      await write('team-ignore', '*.local\n');
      await git('config', 'core.excludesFile', 'team-ignore');
    } else {
      await write(source === 'global' ? '.git/empty-excludes' : '.git/info/exclude', '*.local\n');
    }
    await commitAll();
    await write('settings.local', 'user data');
    await runTurn(async () => {
      if (source === 'relative global') await write('team-ignore', '');
      else await write('.gitignore', '!settings.local\n');
    });

    await rewind();

    expect(await read('settings.local')).toBe('user data');
    expect(await exists('.gitignore')).toBe(false);
    if (source === 'relative global') expect(await read('team-ignore')).toBe('*.local\n');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('keeps an ignored file that the turn committed', async () => {
    await write('.gitignore', 'data.json\n');
    await commitAll();
    await write('data.json', 'user data');
    await runTurn(async () => {
      await write('.gitignore', '');
      await commitAll();
    });

    await rewind();

    expect(await read('data.json')).toBe('user data');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('restores tracked files that match an ignore rule, but keeps ones the snapshot could not see', async () => {
    await write('kept.log', 'base');
    await write('gone.log', 'base');
    await commitAll();
    await write('.gitignore', '*.log\n');
    await commitAll();
    await remove('gone.log');
    await runTurn(async () => {
      await write('kept.log', 'edited');
      await write('gone.log', 'recreated');
    });

    expect((await preview()).filesChanged?.sort()).toEqual(['kept.log']);
    await rewind();

    expect(await read('kept.log')).toBe('base');
    expect(await read('gone.log')).toBe('recreated');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it('swaps files and directories back even when the replacement matches an old rule', async () => {
    await write('.gitignore', 'out/*.txt\nbuild\n');
    await write('out', 'file');
    await write('build/app.js', 'app');
    await git('add', '-f', 'build/app.js');
    await commitAll();
    await runTurn(async () => {
      await write('.gitignore', '');
      await remove('out');
      await write('out/a.txt', 'new');
      await remove('build');
      await write('build', 'file');
    });

    await rewind();

    expect(await read('out')).toBe('file');
    expect(await read('build/app.js')).toBe('app');
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it.each(['ls-tree', 'check-ignore'])('changes nothing when %s fails', async (command) => {
    await write('.gitignore', 'data.json\n');
    await commitAll();
    await write('data.json', 'user data');
    await runTurn(async () => {
      await write('.gitignore', '');
      await write('new.txt', 'new');
    });
    failingGitCommand.name = command;
    failingGitCommand.onFail = () => write('new.txt', 'typed during the rewind');

    await expect(rewind()).rejects.toMatchObject({ code: 'REWIND_GIT_FAILED' });

    expect(await read('data.json')).toBe('user data');
    expect(await read('new.txt')).toBe('typed during the rewind');
    expect(await read('.gitignore')).toBe('');
    expect(commitRewindFilesMock).not.toHaveBeenCalled();
  }, REAL_GIT_TEST_TIMEOUT_MS);
});
