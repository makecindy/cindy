vi.mock('../worktree/recoveryArchiveWorkerClient', async () => {
  const { executeRecoveryArchiveTask } = await import('../worktree/recoveryArchiveTask');
  return { runRecoveryArchiveTask: executeRecoveryArchiveTask };
});
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import syncFs from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { piSubagentRunRoot } from '@cindy/maker-core/pi-subagent-runs';
import { CINDY_SUBAGENT_RUNNER_SOURCE } from '../../../../../packages/maker-core/src/agents/pi/cindy-subagent-runner-source';

import type { WorktreeMeta } from '../worktree/types';
import { formatDirectoryIdentity, formatLegacyDirectoryIdentity } from '../worktree/resourceSafety';

const state = vi.hoisted(() => ({
  root: '', refs: [] as unknown[], runtimePaths: new Set<string>(), realRuntimeLeases: false, registry: new Map<string, WorktreeMeta>(),
}));
const managerMocks = vi.hoisted(() => ({ copy: vi.fn(), create: vi.fn() }));
vi.mock('../userDataPath', () => ({ getUserDataDir: () => state.root, getAppDataDir: () => state.root }));
vi.mock('../worktree/WorktreeManager', async (original) => ({
  ...await original<typeof import('../worktree/WorktreeManager')>(),
  copyClaudeSiviDirs: managerMocks.copy,
  createWorktree: managerMocks.create,
  resolveAvailableWorktreeName: async (_repo: string, name: string) => name,
}));
vi.mock('electron', () => ({
  app: { getPath: () => state.root },
  safeStorage: { encryptString: (text: string) => Buffer.from(text), decryptString: (bytes: Buffer) => bytes.toString() },
}));
vi.mock('../worktree/worktreeStore', () => ({
  get: (id: string) => state.registry.get(id) ?? null,
  getAll: () => [...state.registry.values()], getAllPaths: () => [...state.registry.values()].map((m) => m.path),
  set: async (id: string, meta: WorktreeMeta) => { state.registry.set(id, meta); },
  del: async (id: string) => { state.registry.delete(id); },
}));
vi.mock('../localDb/client/current', () => ({ getDbClient: () => ({ readLocalWorktreeReferences: async () => state.refs }) }));
vi.mock('../worktree/runtimeLeases', async (original) => {
  const actual = await original<typeof import('../worktree/runtimeLeases')>();
  return {
    ...actual,
    readWorktreeRuntimePaths: async (options?: Parameters<typeof actual.readWorktreeRuntimePaths>[0]) => (
      state.realRuntimeLeases ? actual.readWorktreeRuntimePaths(options) : state.runtimePaths
    ),
  };
});
vi.mock('../worktree/gitExec', async (original) => {
  const actual = await original<typeof import('../worktree/gitExec')>();
  return { ...actual, gitExec: vi.fn<typeof actual.gitExec>(async (args, cwd, options) => {
    const isolated = { ...options, extraEnv: { ...options?.extraEnv,
      GIT_CONFIG_GLOBAL: path.join(state.root, 'git-global'), GIT_CONFIG_NOSYSTEM: '1' } };
    if (!args.includes('multibox')) return actual.gitExec(args, cwd, isolated);
    if (args.includes('--version')) return { stdout: 'Multibox fixture', stderr: '' };
    const native = args.map((arg) => arg === 'multibox' ? 'worktree' : arg)
      .filter((arg) => arg !== '--json' && arg !== '--wait');
    const result = await actual.gitExec(native, cwd, isolated);
    if (args.includes('add')) {
      const target = args[args.length - 2];
      for (const file of ['.multibox.toml', path.join('ignored', 'cache.bin')]) {
        const source = path.join(cwd!, file);
        try { await fs.lstat(source); } catch { continue; }
        await fs.mkdir(path.dirname(path.join(target, file)), { recursive: true });
        try { await fs.copyFile(source, path.join(target, file), 1); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
      }
    }
    return result;
  }) };
});

import { checkpointWorktreeForReuse, recycleManagedWorktree, requestWorktreeRecycle } from '../worktree/managedRecycle';
import { restoreRecordedWorktreeWith } from '../worktree/restoreRecoveryCore';
import * as recoveryArchive from '../worktree/recoveryArchive';
import { restoreRecordedWorktree, restoreRecordedWorktreeOutcome } from '../worktree/restoreRecovery';
import { restoreWorktreeFromPlan } from '../worktree/restoreMutation';
import { newRecycleRecord, readRecycleRecord, writeRecycleRecord } from '../worktree/recycleJournal';
import { auditRegisteredWorktrees, releaseObsoleteRecoverySnapshots } from '../worktree/recycleMaintenance';
import { listWorktreeRecycleStatus } from '../worktree/recycleControls';
import { captureWorktreeContent, worktreeContentMatches } from '../worktree/contentSnapshot';
import { getRemovalPreview } from '../worktree/WorktreeManager';
import { GitExecError, gitExec } from '../worktree/gitExec';
import { acquireWorktree, releaseWorktree, parkAll } from '../worktree/WorktreePool';
import { commitVolatileAppSession } from '../appSessionState';
import { createRecoveryArchive } from '../worktree/recoveryArchive';
import { physicalWorktreeKey, worktreeResourceId } from '../worktree/resourceLock';
import { acquireWorktreeRuntimeLease, releaseWorktreeRuntimeLease } from '../worktree/runtimeLeases';
import { seedLegacySharedRuntimeLease } from './fixtures/legacySharedRuntimeLease';

const exec = promisify(execFile);
describe('worktree recovery with real Git', () => {
  let repo: string;
  const git = async (cwd: string, ...args: string[]) => (await exec('git', args, {
    cwd, windowsHide: true, env: { ...process.env, GIT_EDITOR: 'true', GIT_CONFIG_GLOBAL: path.join(state.root, 'git-global'), GIT_CONFIG_NOSYSTEM: '1' },
  })).stdout.trim();
  beforeAll(async () => {
    state.root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-recovery-git-')));
    repo = path.join(state.root, 'repo');
    await fs.mkdir(repo);
    await git(repo, 'init', '-b', 'main');
    await git(repo, 'config', 'user.name', 'Recovery Test');
    await git(repo, 'config', 'user.email', 'recovery-test@localhost');
    await git(repo, 'config', 'core.autocrlf', 'false');
    await fs.writeFile(path.join(repo, 'tracked.txt'), 'base\n');
    await fs.writeFile(path.join(repo, '.gitignore'), '.env\nignored/\n');
    await git(repo, 'add', '.'); await git(repo, 'commit', '-m', 'fixture');
  });
  afterAll(async () => { await fs.rm(state.root, { recursive: true, force: true }); });

  const createFixture = async (name: string) => {
    const worktree = path.join(repo, '.cindy-worktrees', name);
    await git(repo, 'worktree', 'add', '-b', `cindy/${name}`, worktree, 'main');
    await fs.writeFile(path.join(worktree, 'draft.txt'), `${name} contents\n`);
    const meta: WorktreeMeta = { sessionId: name, generation: `${name}-generation`, name, path: worktree, baseRepo: repo, branch: `cindy/${name}`, sourceBranch: 'main', createdAt: '2026-09-08T00:00:00Z' };
    state.registry.set(name, meta);
    state.refs.push({ id: name, status: 'archived', source: 'desktop', currentDatabase: true, workingDir: worktree, worktreePath: worktree });
    return meta;
  };

  it.each(['reserved', 'precreated', 'other-device', 'dirty'] as const)(
    'second remote task preserves an active first checkout (%s) while post-restart leftovers still clean up', async (phase) => {
      const {
        precreateRemoteDraftWorktree,
        recoverPendingRemotePrecreatedWorktrees,
        __testing,
      } = await import('../../renderer/features/cc-agent/remotePrecreatedWorktree');
      await import('../worktree/WorktreeManagerPorts.desktop');
      const manager = await import('../worktree/WorktreeManager');
      const { registerPrecreatedWorktreeDiscardHandler } = await import('../maker-ipc/precreatedWorktreeDiscardHandler');
      const ledger = new Map<string, import('../../shared/remotePrecreatedWorktreeLedger').PendingRemotePrecreatedWorktree>();
      vi.stubGlobal('localStorage', { getItem: () => null });
      __testing.resetActiveWorktreeCreations();
      __testing.setLedgerApi({
        list: async () => ({ records: [...ledger.values()], storageReadable: true }),
        register: async (record) => { ledger.set(record.sessionId, record); return { persisted: true }; },
        forget: async (target) => { ledger.delete(target.sessionId); return { persisted: true }; },
      });
      const handle = vi.fn();
      registerPrecreatedWorktreeDiscardHandler({ handle } as never, {
        assertCaller: () => {},
        withSessionLock: async (_id, task) => task(),
        isSessionClaimed: async () => false,
        discard: manager.discardPrecreatedWorktree,
        discardByRecoveryKey: manager.discardPrecreatedWorktreeByRecoveryKey,
      });
      const discard = handle.mock.calls[0][1];
      const started = Promise.withResolvers<void>();
      const ready = Promise.withResolvers<void>();
      const first = `first-${phase}`;
      const directory = path.join(repo, '.cindy-worktrees', first);
      const discarded: string[] = [];
      const invoke = async (channel: string, [arg]: unknown[]) => {
        if (channel === 'local-db:sessions:get') throw new Error('[NOT_FOUND] no session yet');
        if (channel === 'worktree:discard-precreated') {
          const result = await discard({}, arg);
          if (result.discarded) discarded.push((arg as { sessionId: string }).sessionId);
          return result;
        }
        if (channel !== 'worktree:create') throw new Error(channel);
        const id = (arg as { sessionId: string }).sessionId;
        const meta = {
          ...(arg as WorktreeMeta),
          path: path.join(repo, '.cindy-worktrees', id),
          branch: `cindy/${id}`,
          generation: `gen-${id}`,
          createdAt: new Date().toISOString(),
        };
        await git(repo, 'worktree', 'add', '-b', meta.branch, meta.path, 'main');
        state.registry.set(id, meta);
        if (id === first) {
          if (phase === 'dirty') await fs.writeFile(path.join(directory, 'draft.txt'), 'local change');
          started.resolve();
          if (phase === 'reserved') await ready.promise;
        }
        return { ok: true, meta };
      };
      const start = (id: string, deviceId = 'host-a') => precreateRemoteDraftWorktree({
        sessionId: id,
        dataOwnerId: 'fixture-owner',
        deviceId,
        baseRepo: repo,
        name: id,
        sourceBranch: 'main',
        resolveName: async () => id,
        makeRecoveryKey: () => `fixture-recovery-${id}`,
        isCurrent: () => true,
        progress: { start: vi.fn(), named: vi.fn(), end: vi.fn() },
        invoke,
      });
      try {
        const a = start(first);
        if (phase === 'reserved') await Promise.race([started.promise, a]); else await a;
        expect(ledger.get(first)?.phase).toBe(phase === 'reserved' ? 'reserved' : 'precreated');
        expect(await fs.readFile(path.join(directory, 'tracked.txt'), 'utf8')).toBe('base\n');
        const b = await start(`second-${phase}`, phase === 'other-device' ? 'host-b' : 'host-a');
        ready.resolve();
        expect(await a).toMatchObject({ ok: true, path: directory });
        expect(b).toMatchObject({ ok: true });
        if (phase === 'dirty') {
          expect(await fs.readFile(path.join(directory, 'draft.txt'), 'utf8')).toBe('local change');
        }
        expect(discarded).toEqual([]);
        expect(syncFs.existsSync(directory)).toBe(true);
        expect(state.registry.has(first)).toBe(true);
        expect(await git(repo, 'branch', '--list', `cindy/${first}`)).toContain(`cindy/${first}`);

        if (phase === 'precreated') {
          __testing.resetActiveWorktreeCreations();
          const recovered = await recoverPendingRemotePrecreatedWorktrees({
            deviceId: 'host-a',
            dataOwnerId: 'fixture-owner',
            invoke,
          });
          expect(recovered).toMatchObject({ attempted: 2, recovered: 2, retained: 0, storageReadable: true });
          expect(discarded).toEqual(expect.arrayContaining([first, `second-${phase}`]));
          expect(syncFs.existsSync(directory)).toBe(false);
        }
      } finally {
        ready.resolve();
        __testing.resetActiveWorktreeCreations();
        __testing.setLedgerApi(null);
        vi.unstubAllGlobals();
      }
    },
  );

  it.each(['direct', 'registration', 'database'] as const)('explains worktree retention from Pi records via %s', async (source) => {
    const name = `pi-recycle-${source}`;
    const meta = await createFixture(name);
    const parent = source === 'database' ? await createFixture('pi-recycle-parent') : meta;
    const cwd = source === 'direct' ? meta.path : await fs.mkdtemp(path.join(state.root, 'pi-cwd-'));
    const databasePath = source === 'registration' ? cwd : meta.path;
    state.refs[state.refs.length - 1] = {
      id: parent.sessionId, status: 'archived', source: 'desktop', currentDatabase: true,
      workingDir: databasePath, worktreePath: databasePath,
    };
    const runs = piSubagentRunRoot(path.join(state.root, 'pi-agent-home'), parent.sessionId);
    const runId = randomUUID();
    const runDir = path.join(runs, runId);
    const childConfigHome = path.join(runDir, 'pi-home');
    const sessionDir = path.join(runDir, 'sessions');
    const sessionId = runId + '-1';
    const runnerFile = path.join(runDir, 'runner.cjs');
    const configFile = path.join(runDir, 'config.json');
    const bridgeExtension = path.join(runDir, 'cindy-bridge.ts');
    const peer = path.join(runDir, 'peer.cjs');
    const ready = path.join(runDir, 'peer-ready');
    const release = path.join(runDir, 'peer-release');
    await fs.mkdir(childConfigHome, { recursive: true });
    await fs.mkdir(sessionDir);
    await fs.writeFile(path.join(childConfigHome, 'models.json'), '{"providers":{}}\n');
    await fs.writeFile(bridgeExtension, 'export default function bridge() {}\n');
    await fs.writeFile(runnerFile, CINDY_SUBAGENT_RUNNER_SOURCE);
    await fs.writeFile(peer, String.raw`
const fs = require('node:fs');
const events = require('node:readline').createInterface({ input: process.stdin });
const [ready, release] = process.argv.slice(2, 4);
events.on('line', line => {
  if (JSON.parse(line).type !== 'prompt') return;
  fs.writeFileSync(ready, '');
  const gate = setInterval(() => {
    if (!fs.existsSync(release)) return;
    clearInterval(gate);
    const emit = event => process.stdout.write(JSON.stringify(event) + '\n');
    emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } });
    emit({ type: 'agent_end' });
    emit({ type: 'agent_settled' });
  }, 10);
});
process.stdin.on('end', () => process.exit(0));
`);
    await fs.writeFile(configFile, JSON.stringify({
      version: 1, runId, taskId: 'fixture-task', parentSessionId: parent.sessionId, runDir,
      cwd, binary: process.execPath, binaryPrefixArgs: [peer, ready, release],
      childConfigHome, bridgeExtension, permissionFile: path.join(runDir, 'permission.json'),
      mode: 'single', context: 'fresh', timeoutMs: 8_000,
      tasks: [{ childId: sessionId, stepId: 'step-1', sessionId, sessionDir,
        agent: 'scout', task: 'read the fixture file', tools: 'read', profilePrompt: 'fixture',
        provider: 'fixture', model: 'fixture-model', cwd }],
    }));
    const runner = exec(process.execPath, [runnerFile, configFile], {
      cwd, env: { PATH: process.env.PATH }, timeout: 10_000,
    });
    void runner.catch(() => {});
    const recycle = () => recycleManagedWorktree(meta, { canRemove: async () => true });
    let retained: Awaited<ReturnType<typeof readRecycleRecord>>;
    const checkRetention = async () => {
      expect(await recycle()).toBe(false);
      retained = await readRecycleRecord(meta.path);
      expect(retained).toMatchObject({ phase: 'pending', reason: 'referenced-or-runtime-unavailable' });
    };

    const checkDiagnostic = async (reason: string, referenced: true | null | 'active') => {
      const syncRealpath = vi.spyOn(syncFs, 'realpathSync');
      const asyncRealpath = vi.spyOn(fs, 'realpath');
      try {
        const rows = await listWorktreeRecycleStatus();
        expect.soft(rows).toContainEqual(expect.objectContaining({ path: meta.path, state: 'waiting', reason }));
        expect.soft(syncRealpath.mock.calls.filter(([value]) => value === meta.path)).toHaveLength(0);
        if (referenced === true) {
          expect(asyncRealpath.mock.calls.filter(([value]) => value === meta.path)).toHaveLength(1);
        }
        syncRealpath.mockClear();
        asyncRealpath.mockClear();
        await auditRegisteredWorktrees();
        expect.soft(syncRealpath.mock.calls.filter(([value]) => value === meta.path)).toHaveLength(0);
        if (referenced === true) {
          expect(asyncRealpath.mock.calls.filter(([value]) => value === meta.path)).toHaveLength(2);
        }
      } finally {
        asyncRealpath.mockRestore();
        syncRealpath.mockRestore();
      }
      const audit = JSON.parse(await fs.readFile(path.join(state.root, 'worktree-audit.json'), 'utf8'));
      const entry = audit.entries.find((item: { path: string }) => item.path === meta.path);
      expect(entry).toMatchObject({ directory: 'present' });
      if (referenced === 'active') expect([true, null]).toContain(entry.referenced);
      else expect(entry.referenced).toBe(referenced);
      expect.soft(entry.retentionReason).toBe(reason === 'pi-subagent-reference' ? reason : undefined);
      expect(await readRecycleRecord(meta.path)).toEqual(retained);
      expect(await fs.readFile(path.join(meta.path, 'draft.txt'), 'utf8')).toBe(`${name} contents\n`);
    };

    try {
      await vi.waitFor(() => fs.access(ready), { timeout: 2_500 });
      state.runtimePaths.add(meta.path);
      await checkRetention();
      await checkDiagnostic('in-use', 'active');
      await fs.writeFile(release, '');
      await runner;
      expect(JSON.parse(await fs.readFile(path.join(runDir, 'result.json'), 'utf8'))).toMatchObject({
        state: 'completed',
      });
      state.runtimePaths.delete(meta.path);
      await checkRetention();
      await checkDiagnostic('pi-subagent-reference', true);
      if (source === 'direct') {
        for (const reason of ['referenced-before-removal', 'referenced-before-fallback']) {
          retained = { ...retained!, reason };
          await writeRecycleRecord(retained);
          await checkDiagnostic('pi-subagent-reference', true);
        }
      }
      for (const status of ['active', null]) {
        state.refs.push({ id: 'pi-diagnostic-borrower', status, source: 'desktop',
          currentDatabase: false, workingDir: meta.path });
        await checkDiagnostic('in-use', true);
        state.refs.pop();
      }
      if (source === 'direct' && process.platform !== 'win32') {
        const alias = path.join(state.root, 'pi-quarantine-alias');
        const target = await fs.mkdtemp(path.join(state.root, 'pi-quarantine-'));
        meta.quarantinePath = alias;
        retained!.meta.quarantinePath = alias;
        await writeRecycleRecord(retained!);
        await checkDiagnostic('pi-subagent-reference', true);
        await fs.symlink(target, alias, 'dir');
        state.refs.push({ id: 'pi-diagnostic-borrower', status: 'active', source: 'desktop',
          currentDatabase: false, workingDir: target });
        await checkDiagnostic('in-use', true);
        state.refs.pop();
        await fs.unlink(alias);
        await fs.symlink(alias, alias, 'dir');
        await checkDiagnostic('in-use', true);
      }
      await fs.writeFile(configFile, '{');
      await checkDiagnostic('in-use', null);
    } finally {
      await fs.writeFile(release, '');
      await runner.catch(() => {});
      state.runtimePaths.delete(meta.path);
      state.refs = state.refs.filter((row) => ![meta.sessionId, parent.sessionId, 'pi-diagnostic-borrower'].includes((row as { id: string }).id));
      await fs.rm(runs, { recursive: true, force: true });
    }
  });

  it.each(['unchanged', 'later-edits', 'archive-again'] as const)(
    'recycles a worktree after archive-and-discard: %s',
    async (scenario) => {
      const meta = await createFixture(`discard-${scenario}`);
      const branchHead = await git(repo, 'rev-parse', meta.branch);
      await requestWorktreeRecycle(meta.sessionId);
      await requestWorktreeRecycle(meta.sessionId, [meta.path], true);
      const requested = (await readRecycleRecord(meta.path))!;
      if (scenario === 'later-edits') {
        await fs.writeFile(path.join(meta.path, 'draft.txt'), 'later edits');
      }
      if (scenario === 'archive-again') await requestWorktreeRecycle(meta.sessionId);

      expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
      expect(await git(repo, 'rev-parse', meta.branch)).toBe(branchHead);
      if (scenario === 'unchanged') {
        expect(await restoreRecordedWorktree(meta.sessionId, meta.path)).toBeNull();
        await expect(git(repo, 'rev-parse', '--verify', requested.snapshot!.ref)).rejects.toThrow();
      } else {
        expect(await restoreRecordedWorktree(meta.sessionId, meta.path)).toBe(true);
        expect(await fs.readFile(path.join(meta.path, 'draft.txt'), 'utf8')).toBe(
          scenario === 'later-edits' ? 'later edits' : `discard-${scenario} contents\n`,
        );
      }
    },
  );

  it('restores a Multibox recycle record with caches and the saved staged, unstaged and untracked bytes', async () => {
    const meta = await createFixture('multibox-recorded');
    await fs.writeFile(path.join(repo, '.multibox.toml'), '[carry]\nextra = ["ignored/"]\n');
    await fs.mkdir(path.join(repo, 'ignored'), { recursive: true });
    await fs.writeFile(path.join(repo, 'ignored', 'cache.bin'), 'warm engine cache');
    await fs.writeFile(path.join(meta.path, '.multibox.toml'), '[carry]\nextra = ["own-cache/"]\n');
    await fs.writeFile(path.join(meta.path, 'tracked.txt'), 'staged bytes\n');
    await git(meta.path, 'add', 'tracked.txt');
    await fs.writeFile(path.join(meta.path, 'tracked.txt'), 'working bytes\n');
    try {
      expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
      expect(await restoreRecordedWorktree(meta.sessionId, meta.path)).toBe(true);
      expect(await fs.readFile(path.join(meta.path, 'ignored', 'cache.bin'), 'utf8')).toBe('warm engine cache');
      expect(await fs.readFile(path.join(meta.path, 'tracked.txt'), 'utf8')).toBe('working bytes\n');
      expect(await git(meta.path, 'show', ':tracked.txt')).toBe('staged bytes');
      expect(await fs.readFile(path.join(meta.path, '.multibox.toml'), 'utf8')).toContain('own-cache/');
      expect(await fs.readFile(path.join(meta.path, 'draft.txt'), 'utf8')).toBe('multibox-recorded contents\n');
      expect(await git(meta.path, 'symbolic-ref', 'HEAD')).toBe('refs/heads/cindy/multibox-recorded');
      expect((await readRecycleRecord(meta.path))?.phase).toBe('restored');
    } finally {
      await fs.rm(path.join(repo, '.multibox.toml'), { force: true });
      await fs.rm(path.join(repo, 'ignored', 'cache.bin'), { force: true });
    }
  }, 30_000);

  it.each(['resume', 'files', 'index', 'head'] as const)('handles interrupted Multibox metadata restoration: %s', async (change) => {
    const meta = await createFixture(`multibox-resume-${change}`);
    const config = path.join(repo, '.multibox.toml');
    await fs.writeFile(config, '[carry]\n');
    const execute = vi.mocked(gitExec).getMockImplementation()!;
    let interrupted = false;
    vi.mocked(gitExec).mockImplementation(async (args, cwd, options) => {
      const result = await execute(args, cwd, options);
      if (!interrupted && args[0] === 'update-ref' && args[1] === '--no-deref' && args[2] === 'HEAD') {
        interrupted = true;
        throw new Error('interrupted after HEAD restoration');
      }
      return result;
    });
    try {
      expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
      await expect(restoreRecordedWorktree(meta.sessionId, meta.path)).rejects.toThrow('interrupted after HEAD restoration');
      vi.mocked(gitExec).mockImplementation(execute);
      const record = (await readRecycleRecord(meta.path))!;
      expect(record.multiboxRestore).toBe(true);
      if (change === 'files') await fs.writeFile(path.join(meta.path, 'newer.txt'), 'new user file');
      if (change === 'index') {
        await fs.writeFile(path.join(meta.path, 'tracked.txt'), 'new staged bytes');
        await git(meta.path, 'add', 'tracked.txt');
        await fs.writeFile(path.join(meta.path, 'tracked.txt'), 'base\n');
      }
      if (change === 'head') await git(meta.path, 'commit', '--allow-empty', '-m', 'new user commit');
      const head = await git(meta.path, 'rev-parse', 'HEAD');
      expect(await restoreRecordedWorktree(meta.sessionId, meta.path)).toBe(change === 'resume');
      expect(await git(meta.path, 'rev-parse', 'HEAD')).toBe(head);
      if (change === 'resume') {
        expect(await git(meta.path, 'symbolic-ref', 'HEAD')).toBe(`refs/heads/${meta.branch}`);
        expect((await readRecycleRecord(meta.path))?.multiboxRestore).toBeUndefined();
      } else {
        expect(await git(repo, 'rev-parse', record.snapshot!.ref)).toBe(record.snapshot!.commit);
        expect((await readRecycleRecord(meta.path))?.phase).toBe('restoring');
        if (change === 'files') expect(await fs.readFile(path.join(meta.path, 'newer.txt'), 'utf8')).toBe('new user file');
        if (change === 'index') expect(await git(meta.path, 'show', ':tracked.txt')).toBe('new staged bytes');
      }
    } finally {
      vi.mocked(gitExec).mockImplementation(execute);
      await fs.rm(config, { force: true });
    }
  }, 30_000);

  it('preserves a concurrent-user-branch switch during Multibox HEAD restoration', async () => {
    const meta = await createFixture('multibox-head-race');
    const config = path.join(repo, '.multibox.toml');
    await fs.writeFile(config, '[carry]\n');
    const userHead = await git(repo, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'user branch head');
    await git(repo, 'branch', 'user-during-restore', userHead);
    const execute = vi.mocked(gitExec).getMockImplementation()!;
    let switched = false;
    vi.mocked(gitExec).mockImplementation(async (args, cwd, options) => {
      const writesHead = (args[0] === 'reset' && args[1] === '--soft')
        || (args[0] === 'update-ref' && args[2] === 'HEAD');
      if (!switched && writesHead) {
        switched = true;
        await git(meta.path, 'switch', 'user-during-restore');
      }
      return execute(args, cwd, options);
    });
    try {
      expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
      const restored = await restoreRecordedWorktree(meta.sessionId, meta.path).catch(() => false);
      expect(switched).toBe(true);
      expect(await git(repo, 'rev-parse', 'refs/heads/user-during-restore')).toBe(userHead);
      expect(restored).toBe(false);
      const record = (await readRecycleRecord(meta.path))!;
      expect(await git(repo, 'rev-parse', record.snapshot!.ref)).toBe(record.snapshot!.commit);
      expect(await git(repo, 'show', `${record.snapshot!.commit}:draft.txt`)).toBe('multibox-head-race contents');
    } finally {
      vi.mocked(gitExec).mockImplementation(execute);
      await fs.rm(config, { force: true });
    }
  }, 30_000);

  it('restores a recycled worktree the same task already reopened, but not one another task is using', async () => {
    const meta = await createFixture('reopened-by-engine-switch');
    expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
    await fs.mkdir(path.join(state.root, '.dev-instances'), { recursive: true });
    state.realRuntimeLeases = true;
    const own = (await acquireWorktreeRuntimeLease(meta.sessionId, meta.path))!;
    const borrower = (await acquireWorktreeRuntimeLease('other-task', meta.path))!;
    try {
      expect(await restoreRecordedWorktreeOutcome(meta.sessionId, meta.path)).toBe('in-use');
      await expect(fs.stat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
      await releaseWorktreeRuntimeLease(borrower);
      expect(await restoreRecordedWorktreeOutcome(meta.sessionId, meta.path)).toBe(true);
      expect(await fs.readFile(path.join(meta.path, 'draft.txt'), 'utf8')).toBe('reopened-by-engine-switch contents\n');
    } finally {
      state.realRuntimeLeases = false;
      await releaseWorktreeRuntimeLease(borrower);
      await releaseWorktreeRuntimeLease(own);
    }
  }, 30_000);

  it('preserves a legacy borrowed source after build scripts clean the worktree', async () => {
    const meta = await createFixture('borrowed-clean');
    const gitDir = await git(meta.path, 'rev-parse', '--absolute-git-dir');
    const lease = await seedLegacySharedRuntimeLease(state.root, meta.path, path.join(gitDir, 'locked'));
    try {
      await git(meta.path, 'clean', '-fdx');
      await expect(fs.stat(path.join(meta.path, 'draft.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(checkpointWorktreeForReuse(meta)).rejects.toThrow('worktree is locked');
      expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(false);
      await expect(git(repo, 'worktree', 'remove', '--force', meta.path)).rejects.toThrow();
      expect(await fs.readFile(path.join(meta.path, 'tracked.txt'), 'utf8')).toBe('base\n');
      await releaseWorktreeRuntimeLease(lease);
      expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
    } finally { await releaseWorktreeRuntimeLease(lease); }
  }, 30_000);

  it('restores detached HEAD, staged-only bytes, unstaged and untracked files without keeping ignored files', async () => {
    const worktree = path.join(repo, '.cindy-worktrees', 'recover');
    await git(repo, 'worktree', 'add', '-b', 'cindy/recover', worktree, 'main');
    await git(worktree, 'checkout', '--detach');
    const head = await git(worktree, 'rev-parse', 'HEAD');
    await fs.writeFile(path.join(worktree, 'tracked.txt'), 'staged\n');
    await git(worktree, 'add', 'tracked.txt');
    await fs.writeFile(path.join(worktree, 'tracked.txt'), 'unstaged\n');
    await fs.writeFile(path.join(worktree, '.env'), 'INVALID_TEST_SECRET=keep-me\n');
    await fs.writeFile(path.join(worktree, 'untracked.txt'), 'untracked content\n');
    await fs.mkdir(path.join(worktree, 'ignored'));
    await fs.writeFile(path.join(worktree, 'ignored', 'data.bin'), Buffer.from([0, 255, 10, 48]));
    const meta: WorktreeMeta = { sessionId: 'recover', generation: 'generation-one', name: 'recover', path: worktree, baseRepo: repo, branch: 'cindy/recover', sourceBranch: 'main', createdAt: '2026-09-08T00:00:00Z' };
    state.registry.set(meta.sessionId, meta);
    state.refs = [{ id: meta.sessionId, status: 'archived', source: 'desktop', currentDatabase: true, workingDir: worktree, worktreePath: worktree }];
    const recycled = await recycleManagedWorktree(meta, { canRemove: async () => true });
    expect(recycled, JSON.stringify(await readRecycleRecord(worktree))).toBe(true);
    await expect(fs.stat(worktree)).rejects.toMatchObject({ code: 'ENOENT' });
    const record = await readRecycleRecord(worktree);
    expect(record?.snapshot?.head).toBe(head);
    expect(record?.archive).toBeUndefined();
    expect((await fs.readdir(path.join(state.root, 'worktree-recycle'))).filter((name) => name.endsWith('.enc'))).toEqual([]);
    const savedTree = await git(repo, 'ls-tree', '-r', '--name-only', record!.snapshot!.commit);
    expect(savedTree).not.toContain('.env');
    expect(savedTree).not.toContain('ignored/');
    expect(savedTree).toContain('untracked.txt');
    expect(await restoreRecordedWorktree(meta.sessionId, worktree)).toBe(true);
    expect(await git(worktree, 'rev-parse', 'HEAD')).toBe(head);
    await expect(git(worktree, 'symbolic-ref', '--quiet', 'HEAD')).rejects.toThrow();
    expect(await git(worktree, 'show', ':tracked.txt')).toBe('staged');
    expect(await fs.readFile(path.join(worktree, 'tracked.txt'), 'utf8')).toBe('unstaged\n');
    expect(await fs.readFile(path.join(worktree, 'untracked.txt'), 'utf8')).toBe('untracked content\n');
    await expect(fs.stat(path.join(worktree, '.env'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(path.join(worktree, 'ignored'))).rejects.toMatchObject({ code: 'ENOENT' });
    const status = await git(worktree, 'status', '--porcelain');
    expect(status).toContain('MM tracked.txt');
    expect(status).toContain('?? untracked.txt');
    expect((await readRecycleRecord(worktree))?.phase).toBe('restored');
  }, 60_000);

  it('restores an attached branch and advances it with subsequent commits', async () => {
    const meta = await createFixture('attached');
    expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
    expect((await readRecycleRecord(meta.path))?.snapshot?.headRef).toBe('refs/heads/cindy/attached');
    expect(await restoreRecordedWorktree(meta.sessionId, meta.path)).toBe(true);
    expect(await git(meta.path, 'symbolic-ref', 'HEAD')).toBe('refs/heads/cindy/attached');
    await git(meta.path, 'add', 'draft.txt');
    await git(meta.path, 'commit', '-m', 'continue restored work');
    expect(await git(repo, 'rev-parse', 'cindy/attached')).toBe(await git(meta.path, 'rev-parse', 'HEAD'));
  }, 30_000);

  it('deletes nested repositories instead of waiting on them and restores only saved files', async () => {
    const meta = await createFixture('nested');
    const cloned = path.join(meta.path, 'vendor', 'cloned');
    await fs.mkdir(cloned, { recursive: true });
    await git(cloned, 'init', '-b', 'main');
    await fs.writeFile(path.join(cloned, 'lib.txt'), 'nested\n');
    await git(cloned, 'add', 'lib.txt');
    await git(cloned, '-c', 'user.name=Nested', '-c', 'user.email=nested@localhost', 'commit', '-m', 'nested');
    await fs.writeFile(path.join(meta.path, 'vendor', 'notes.txt'), 'beside the clone\n');
    const scaffold = path.join(meta.path, 'scaffold');
    await fs.mkdir(scaffold);
    await git(scaffold, 'init');
    await fs.writeFile(path.join(scaffold, 'app.txt'), 'generated\n');
    expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
    await expect(fs.stat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
    const record = (await readRecycleRecord(meta.path))!;
    const savedTree = await git(repo, 'ls-tree', '-r', '--name-only', record.snapshot!.commit);
    expect(savedTree.split('\n')).toEqual(expect.arrayContaining(['draft.txt', 'vendor/notes.txt']));
    expect(savedTree).not.toContain('vendor/cloned');
    expect(savedTree).not.toContain('scaffold');
    expect(await restoreRecordedWorktree(meta.sessionId, meta.path)).toBe(true);
    expect(await fs.readFile(path.join(meta.path, 'draft.txt'), 'utf8')).toBe('nested contents\n');
    expect(await fs.readFile(path.join(meta.path, 'vendor', 'notes.txt'), 'utf8')).toBe('beside the clone\n');
    await expect(fs.stat(cloned)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await git(repo, 'for-each-ref', record.snapshot!.ref)).toBe('');
  }, 30_000);

  it('saves tracked edits hidden by assume-unchanged without touching the live index flag', async () => {
    const meta = await createFixture('hidden-edit');
    await git(meta.path, 'update-index', '--assume-unchanged', 'tracked.txt');
    await fs.writeFile(path.join(meta.path, 'tracked.txt'), 'local only\n');
    const probe = await captureWorktreeContent(meta.path, 'refs/cindy/worktree-recovery/probe/hidden', { includeUntracked: true });
    expect(await git(repo, 'show', `${probe.tree}:tracked.txt`)).toBe('local only');
    expect(await git(meta.path, 'ls-files', '-v', 'tracked.txt')).toBe('h tracked.txt');
    await git(repo, 'update-ref', '-d', probe.ref);

    expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
    expect(await restoreRecordedWorktree(meta.sessionId, meta.path)).toBe(true);
    expect(await fs.readFile(path.join(meta.path, 'tracked.txt'), 'utf8')).toBe('local only\n');
  }, 30_000);

  it('recycles a worktree when only the base repository has the .worktreeinclude file', async () => {
    const meta = await createFixture('include-source-only');
    const rules = path.join(repo, '.worktreeinclude');
    const source = path.join(repo, '.env');
    try {
      await fs.unlink(path.join(meta.path, 'draft.txt'));
      await fs.writeFile(rules, '.env\n');
      await fs.writeFile(source, 'base');
      expect(syncFs.existsSync(path.join(meta.path, '.env'))).toBe(false);
      expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
      expect(syncFs.existsSync(meta.path)).toBe(false);
      expect(await fs.readFile(source, 'utf8')).toBe('base');
    } finally {
      await fs.rm(rules, { force: true });
      await fs.rm(source, { force: true });
    }
  }, 60_000);

  it('checks .worktreeinclude copies even with an unreadable base directory', async () => {
    const rules = path.join(repo, '.worktreeinclude');
    const source = path.join(repo, '.env');
    const locked = path.join(repo, 'ignored', 'locked');
    const readdir = fs.readdir;
    await fs.mkdir(locked, { recursive: true });
    const spy = vi.spyOn(fs, 'readdir').mockImplementation(async (dir, options) => {
      if (dir === locked) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return readdir(dir, options);
    });
    try {
      await fs.writeFile(rules, '**/.env\n');
      await fs.writeFile(source, 'base');
      for (const content of ['base', 'edited']) {
        const meta = await createFixture('include-unreadable-' + content);
        const copy = path.join(meta.path, '.env');
        await fs.unlink(path.join(meta.path, 'draft.txt'));
        await fs.writeFile(copy, content);
        spy.mockClear();
        const removed = await recycleManagedWorktree(meta, { canRemove: async () => true });
        expect(spy.mock.calls.some(([dir]) => dir === locked)).toBe(true);
        expect.soft(removed).toBe(content === 'base');
        if (content === 'base') expect.soft(syncFs.existsSync(meta.path)).toBe(false);
        else {
          expect(await fs.readFile(copy, 'utf8')).toBe('edited');
          expect((await readRecycleRecord(meta.path))?.reason).toBe('include-files-changed');
        }
      }
    } finally {
      spy.mockRestore();
      await fs.rmdir(locked);
      await fs.rm(rules, { force: true });
      await fs.rm(source, { force: true });
    }
  }, 90_000);

  it.each([
    ['.worktreeinclude', 'broken'],
    ['.xdtworktreeinclude', 'broken'],
    ['.worktreeinclude', 'healthy'],
    ['.worktreeinclude', 'absent'],
  ] as const)('checks .worktreeinclude rule paths before recycle: %s %s', async (name, mode) => {
    const meta = await createFixture(`rule-link-${name.slice(1)}-${mode}`);
    const rules = path.join(repo, name);
    const target = path.join(repo, 'temporary-include-rules');
    const source = path.join(repo, '.env');
    const copy = path.join(meta.path, '.env');
    const includes = await import('../worktree/includePatternsEngine');
    await fs.unlink(path.join(meta.path, 'draft.txt'));
    await fs.writeFile(target, '.env\n');
    try {
      await fs.symlink(path.basename(target), rules, 'file');
      await fs.writeFile(source, 'base');
      await includes.applyWorktreeIncludeFile(repo, meta.path);
      expect(await fs.readFile(copy, 'utf8')).toBe('base');
      if (mode === 'absent') await fs.unlink(rules);
      else await fs.writeFile(copy, 'edit');
      if (mode === 'broken') {
        await fs.unlink(target);
        expect((await fs.lstat(rules)).isSymbolicLink()).toBe(true);
        await expect(fs.readFile(rules)).rejects.toMatchObject({ code: 'ENOENT' });
        expect(await includes.listChangedWorktreeIncludeFiles(repo, meta.path)).toEqual([]);
      }
      expect(await git(meta.path, 'status', '--porcelain')).toBe('');
      expect(await git(meta.path, 'check-ignore', '.env')).toBe('.env');
      const removed = await recycleManagedWorktree(meta, { canRemove: async () => true });
      const record = await readRecycleRecord(meta.path);
      expect(record?.snapshot).toBeDefined();
      const files = await git(repo, 'ls-tree', '-r', '--name-only', record!.snapshot!.tree);
      expect(files.split('\n')).not.toContain('.env');
      expect(await fs.readFile(source, 'utf8')).toBe('base');
      expect(removed).toBe(mode === 'absent');
      if (mode !== 'absent') {
        expect(await fs.readFile(copy, 'utf8')).toBe('edit');
        expect(record?.reason).toBe(mode === 'broken' ? 'include-check-failed' : 'include-files-changed');
      }
    } finally {
      for (const item of [rules, target, source]) await fs.rm(item, { force: true });
    }
  }, 30_000);

  it.each([
    ['leading', ' .env'],
    ...(process.platform === 'win32' ? [] : [['trailing', '.env ']]),
    ['ordinary', 'other.env'],
  ])('distinguishes ignored .worktreeinclude copies from tracked siblings: %s', async (kind, sibling) => {
    const meta = await createFixture('sibling-' + kind);
    const rules = path.join(repo, '.worktreeinclude');
    const source = path.join(repo, '.env');
    const copy = path.join(meta.path, '.env');
    const includes = await import('../worktree/includePatternsEngine');
    await fs.writeFile(rules, '.env\n');
    try {
      await fs.writeFile(source, 'base');
      await includes.applyWorktreeIncludeFile(repo, meta.path);
      expect(await fs.readFile(copy, 'utf8')).toBe('base');
      await fs.writeFile(copy, 'edit');
      await fs.unlink(path.join(meta.path, 'draft.txt'));
      await fs.writeFile(path.join(meta.path, sibling), 'tracked sibling');
      await git(meta.path, 'add', '-f', '--', sibling);
      await git(meta.path, 'commit', '-m', 'track another file');
      expect(await git(meta.path, 'status', '--porcelain')).toBe('');
      expect(await git(meta.path, 'check-ignore', '.env')).toBe('.env');
      const removed = await recycleManagedWorktree(meta, { canRemove: async () => true });
      const record = await readRecycleRecord(meta.path);
      const { stdout: names } = await exec('git', ['ls-tree', '-r', '--name-only', '-z', record!.snapshot!.tree], { cwd: repo });
      expect(names.split('\0')).toContain(sibling);
      expect(names.split('\0')).not.toContain('.env');
      expect(removed).toBe(false);
      expect(record?.reason).toBe('include-files-changed');
      expect(await fs.readFile(copy, 'utf8')).toBe('edit');
      expect(await fs.readFile(source, 'utf8')).toBe('base');
    } finally {
      await fs.rm(rules, { force: true });
      await fs.rm(source, { force: true });
    }
  }, 30_000);

  it.each([
    ['staged', 'edit'], ['committed', 'edit'], ['staged', 'base'], ['committed', 'base'],
  ] as const)('compares .worktreeinclude copies after the base file is %s: %s', async (tracking, content) => {
    const meta = await createFixture(`include-${tracking}-${content}`);
    const includes = await import('../worktree/includePatternsEngine');
    const rules = path.join(repo, '.worktreeinclude');
    const source = path.join(repo, '.env');
    const copy = path.join(meta.path, '.env');
    const start = await git(repo, 'rev-parse', 'HEAD');
    await fs.writeFile(rules, '.env\n');
    await fs.writeFile(source, 'base');
    try {
      await includes.applyWorktreeIncludeFile(repo, meta.path);
      expect(await fs.readFile(copy, 'utf8')).toBe('base');
      if (content === 'edit') await fs.writeFile(copy, content);
      await git(repo, 'add', '-f', '.env');
      if (tracking === 'committed') await git(repo, 'commit', '-m', 'track example');
      await fs.unlink(path.join(meta.path, 'draft.txt'));
      expect(await git(meta.path, 'status', '--porcelain')).toBe('');
      expect(await git(meta.path, 'check-ignore', '.env')).toBe('.env');
      expect(await includes.listChangedWorktreeIncludeFiles(repo, meta.path)).toEqual([]);
      const removed = await recycleManagedWorktree(meta, { canRemove: async () => true });
      const record = await readRecycleRecord(meta.path);
      expect(record?.snapshot).toBeDefined();
      const files = await git(repo, 'ls-tree', '-r', '--name-only', record!.snapshot!.tree);
      expect(files.split('\n')).not.toContain('.env');
      expect(await fs.readFile(source, 'utf8')).toBe('base');
      expect(removed).toBe(content === 'base');
      if (content === 'edit') {
        expect(await fs.readFile(copy, 'utf8')).toBe('edit');
        expect(record?.reason).toBe('include-files-changed');
      } else {
        expect(syncFs.existsSync(meta.path)).toBe(false);
      }
    } finally {
      await git(repo, 'reset', '--mixed', start);
      await fs.rm(rules, { force: true });
      await fs.rm(source, { force: true });
    }
  }, 30_000);

  it.each([
    'unchanged', 'edited', 'worktree-only', 'source-deleted', 'retry', 'check-failed', 'unreadable-rules', 'multibox',
  ] as const)(
    'protects ignored .worktreeinclude files during recycle: %s',
    async scenario => {
      const includes = await import('../worktree/includePatternsEngine');
      const meta = await createFixture('include-' + scenario);
      const leases = await import('../worktree/runtimeLeases');
      if (scenario === 'multibox') meta.multibox = true;
      const rules = path.join(repo, '.worktreeinclude');
      const source = path.join(repo, '.env');
      const copy = path.join(meta.path, '.env');
      await fs.unlink(path.join(meta.path, 'draft.txt'));
      await fs.writeFile(rules, '.env\n');
      try {
        if (scenario !== 'worktree-only') {
          await fs.writeFile(source, 'base');
          await includes.applyWorktreeIncludeFile(repo, meta.path);
          expect(await fs.readFile(copy, 'utf8')).toBe('base');
        }
        if (scenario === 'unreadable-rules') {
          await fs.unlink(rules);
          await fs.mkdir(rules);
          await fs.writeFile(copy, 'edit');
        }
        if (scenario === 'source-deleted') await fs.unlink(source);
        if (scenario === 'edited' || scenario === 'worktree-only' || scenario === 'retry') {
          await fs.writeFile(copy, 'edit');
        }
        if (scenario === 'retry') {
          const record = await newRecycleRecord(meta);
          record.snapshot = await captureWorktreeContent(meta.path, 'refs/cindy/worktree-recovery/' + record.id + '/retry', {
            includeUntracked: true,
          });
          record.phase = 'removing';
          record.removingSince = Date.now() + 1000;
          record.removalDiscardable = ['.env'];
          await writeRecycleRecord(record);
        }
        expect(await git(meta.path, 'status', '--porcelain')).toBe('');
        const before = await fs.readFile(copy);
        const failure = scenario === 'check-failed'
          ? vi.spyOn(includes, 'listChangedWorktreeIncludeFiles').mockRejectedValue(new Error('comparison unavailable'))
          : undefined;
        const lateEdit = scenario === 'multibox'
          ? vi.spyOn(leases, 'reapAbandonedWorktreeRuntimeLeases').mockImplementationOnce(async () => {
            await fs.writeFile(copy, 'edit');
            return 0;
          })
          : undefined;
        let removed: boolean;
        try {
          removed = await recycleManagedWorktree(meta, { canRemove: async () => true });
        } finally {
          failure?.mockRestore();
          lateEdit?.mockRestore();
        }
        const record = await readRecycleRecord(meta.path);
        if (record?.snapshot) {
          expect((await git(repo, 'ls-tree', '-r', '--name-only', record.snapshot.tree)).split('\n')).not.toContain('.env');
        }
        if (scenario === 'unchanged') {
          expect(removed).toBe(true);
          expect(syncFs.existsSync(meta.path)).toBe(false);
          expect(await fs.readFile(source)).toEqual(before);
        } else {
          expect(removed).toBe(false);
          expect(await fs.readFile(copy)).toEqual(scenario === 'multibox' ? Buffer.from('edit') : before);
          const failed = scenario === 'check-failed' || scenario === 'unreadable-rules';
          expect(record?.reason).toBe(failed ? 'include-check-failed' : 'include-files-changed');
          expect(record?.retryPolicy?.state).toBe(failed ? 'retrying' : 'waiting');
        }
      } finally {
        await fs.rm(rules, { recursive: true, force: true });
        await fs.rm(source, { force: true });
      }
    },
    30_000,
  );

  it.each(['fallback', 'rm-retry'] as const)('checks .worktreeinclude again before %s', async scenario => {
    const meta = await createFixture('include-' + scenario);
    const rules = path.join(repo, '.worktreeinclude');
    const source = path.join(repo, '.env');
    const copy = path.join(meta.path, '.env');
    const originalGit = vi.mocked(gitExec).getMockImplementation()!;
    const originalRm = fs.rm;
    const edit = async () => {
      await fs.writeFile(copy, 'late');
      await fs.utimes(copy, 1, 1);
    };
    await fs.writeFile(rules, '.env\n');
    await fs.writeFile(source, 'base');
    await fs.writeFile(copy, 'base');
    let attempts = 0;
    const remove = vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (String(target) === meta.path && ++attempts === 1 && scenario === 'rm-retry') {
        await edit();
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      return originalRm(target, options);
    });
    vi.mocked(gitExec).mockImplementation(async (args, cwd, options) => {
      if (args.includes('remove') && args.includes(meta.path)) {
        if (scenario === 'fallback') await edit();
        throw new Error('worktree removal failed');
      }
      return originalGit(args, cwd, options);
    });
    try {
      expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(false);
      expect(await fs.readFile(copy, 'utf8')).toBe('late');
      expect(attempts).toBe(scenario === 'fallback' ? 0 : 1);
      expect((await readRecycleRecord(meta.path))?.reason).toBe('include-files-changed');
    } finally {
      remove.mockRestore();
      vi.mocked(gitExec).mockImplementation(originalGit);
      await fs.rm(rules, { force: true });
      await fs.rm(source, { force: true });
    }
  }, 30_000);

  it('resumes a partial removal from the original snapshot and stops at a file written since', async () => {
    const meta = await createFixture('resumed');
    const record = await newRecycleRecord(meta);
    record.snapshot = await captureWorktreeContent(meta.path, `refs/cindy/worktree-recovery/${record.id}/resumed`, { includeUntracked: true });
    record.phase = 'removing';
    record.removingSince = Date.now();
    record.removalDiscardable = [];
    await writeRecycleRecord(record);
    await fs.rm(path.join(meta.path, 'draft.txt'));
    const late = path.join(meta.path, 'late.txt');
    await fs.writeFile(late, 'written after removal began\n');
    const later = new Date(record.removingSince + 60_000);
    await fs.utimes(late, later, later);

    expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(false);
    const waiting = (await readRecycleRecord(meta.path))!;
    expect(waiting.reason).toBe('residual-files-changed');
    expect(waiting.snapshot!.commit).toBe(record.snapshot.commit);
    expect(await fs.readFile(late, 'utf8')).toBe('written after removal began\n');
    await fs.rm(late);

    const moved = path.join(meta.path, 'moved-in.txt');
    await fs.writeFile(moved, 'kept its original timestamps\n');
    waiting.removingSince = Date.now() + 60_000;
    await writeRecycleRecord(waiting);
    expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(false);
    expect((await readRecycleRecord(meta.path))?.reason).toBe('residual-files-changed');
    expect(await fs.readFile(moved, 'utf8')).toBe('kept its original timestamps\n');

    await fs.rm(moved);
    expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
    await expect(fs.stat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await restoreRecordedWorktree(meta.sessionId, meta.path)).toBe(true);
    expect(await fs.readFile(path.join(meta.path, 'draft.txt'), 'utf8')).toBe('resumed contents\n');
  }, 30_000);

  it('drops a superseded snapshot at once and a deleted task\'s snapshot only in the startup sweep', async () => {
    const meta = await createFixture('retention');
    const record = await newRecycleRecord(meta);
    record.snapshot = await captureWorktreeContent(meta.path, `refs/cindy/worktree-recovery/${record.id}/older`, { includeUntracked: true });
    record.phase = 'snapshotted';
    await writeRecycleRecord(record);
    await fs.writeFile(path.join(meta.path, 'draft.txt'), 'edited after the first snapshot\n');
    expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
    const removed = (await readRecycleRecord(meta.path))!;
    expect(removed.snapshot!.ref).not.toBe(record.snapshot.ref);
    expect(await git(repo, 'for-each-ref', record.snapshot.ref)).toBe('');

    const owner = (status: string) => async () => [
      { id: meta.sessionId, status, source: 'desktop', currentDatabase: true, workingDir: meta.path, worktreePath: meta.path },
    ];
    await releaseObsoleteRecoverySnapshots(owner('archived'));
    expect(await git(repo, 'for-each-ref', removed.snapshot!.ref)).not.toBe('');
    await releaseObsoleteRecoverySnapshots(owner('deleted'));
    expect(await git(repo, 'for-each-ref', removed.snapshot!.ref)).toBe('');
  }, 30_000);

  it('keeps an advanced branch and its missing worktree untouched', async () => {
    const meta = await createFixture('advanced');
    expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
    const { stdout } = await exec('git', ['commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'external advance'], {
      cwd: repo, windowsHide: true, env: { ...process.env, GIT_CONFIG_GLOBAL: path.join(state.root, 'git-global'), GIT_CONFIG_NOSYSTEM: '1' },
    });
    const advanced = stdout.trim();
    await git(repo, 'update-ref', 'refs/heads/cindy/advanced', advanced);
    expect(await restoreRecordedWorktree(meta.sessionId, meta.path)).toBe(false);
    expect(await git(repo, 'rev-parse', 'cindy/advanced')).toBe(advanced);
    await expect(fs.stat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 30_000);

  it('recreates a deleted saved branch at its original HEAD before restoring files', async () => {
    const meta = await createFixture('deleted-branch');
    await git(meta.path, 'commit', '--allow-empty', '-m', 'saved branch head');
    const head = await git(meta.path, 'rev-parse', 'HEAD');
    expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
    await git(repo, 'branch', '-D', meta.branch);

    expect(await restoreRecordedWorktree(meta.sessionId, meta.path)).toBe(true);
    expect(await git(meta.path, 'symbolic-ref', 'HEAD')).toBe(`refs/heads/${meta.branch}`);
    expect(await git(meta.path, 'rev-parse', 'HEAD')).toBe(head);
    expect(await fs.readFile(path.join(meta.path, 'draft.txt'), 'utf8')).toBe('deleted-branch contents\n');
  }, 30_000);

  it('does not overwrite a branch created concurrently with missing-branch recovery', async () => {
    const meta = await createFixture('branch-race');
    expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
    await git(repo, 'branch', '-D', meta.branch);
    const advanced = await git(repo, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'concurrent branch');
    const headRef = `refs/heads/${meta.branch}`;
    const originalGit = vi.mocked(gitExec).getMockImplementation()!;
    let raced = false;
    vi.mocked(gitExec).mockImplementation(async (args, cwd, options) => {
      if (args[0] === 'update-ref' && args.includes(headRef)) {
        raced = true;
        await git(repo, 'update-ref', headRef, advanced);
      }
      return originalGit(args, cwd, options);
    });
    try {
      await expect(restoreRecordedWorktree(meta.sessionId, meta.path)).rejects.toThrow();
      expect(raced).toBe(true);
      expect(await git(repo, 'rev-parse', headRef)).toBe(advanced);
      await expect(fs.stat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await readRecycleRecord(meta.path))?.phase).toBe('removed');
    } finally {
      vi.mocked(gitExec).mockImplementation(originalGit);
    }
  }, 30_000);

  it('does not treat a failed branch lookup as evidence that the branch is missing', async () => {
    const meta = await createFixture('branch-read-error');
    expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
    await git(repo, 'branch', '-D', meta.branch);
    const headRef = `refs/heads/${meta.branch}`;
    const originalGit = vi.mocked(gitExec).getMockImplementation()!;
    vi.mocked(gitExec).mockImplementation(async (args, cwd, options) => {
      if (args[0] === 'show-ref' && args.includes(headRef)) {
        throw new GitExecError({ args, exitCode: 128, stdout: '', stderr: 'cannot read refs' });
      }
      return originalGit(args, cwd, options);
    });
    try {
      await expect(restoreRecordedWorktree(meta.sessionId, meta.path)).rejects.toThrow('cannot read refs');
      await expect(git(repo, 'show-ref', '--verify', '--quiet', headRef)).rejects.toThrow();
      await expect(fs.stat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      vi.mocked(gitExec).mockImplementation(originalGit);
    }
  }, 30_000);

  it('does not take a saved branch from another worktree', async () => {
    const meta = await createFixture('occupied');
    expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
    const elsewhere = path.join(state.root, 'branch-occupant');
    await git(repo, 'worktree', 'add', elsewhere, 'cindy/occupied');
    await fs.writeFile(path.join(elsewhere, 'user-edit.txt'), 'keep occupant\n');
    await expect(restoreRecordedWorktree(meta.sessionId, meta.path)).rejects.toThrow();
    expect(await git(elsewhere, 'symbolic-ref', 'HEAD')).toBe('refs/heads/cindy/occupied');
    expect(await fs.readFile(path.join(elsewhere, 'user-edit.txt'), 'utf8')).toBe('keep occupant\n');
    expect(state.registry.has(meta.sessionId)).toBe(false);
  }, 30_000);

  it('taking a snapshot never modifies the original index or working files', async () => {
    const worktree = path.join(repo, '.cindy-worktrees', 'snapshot');
    await git(repo, 'worktree', 'add', '-b', 'cindy/snapshot', worktree, 'main');
    await fs.writeFile(path.join(worktree, 'tracked.txt'), 'staged\n');
    await git(worktree, 'add', 'tracked.txt');
    await fs.writeFile(path.join(worktree, 'tracked.txt'), 'current\n');
    const index = await git(worktree, 'rev-parse', '--path-format=absolute', '--git-path', 'index');
    const before = await fs.readFile(index);
    await captureWorktreeContent(worktree, 'refs/cindy/worktree-recovery/test');
    expect(await fs.readFile(index)).toEqual(before);
    expect(await fs.readFile(path.join(worktree, 'tracked.txt'), 'utf8')).toBe('current\n');
  }, 30_000);

  it('repairs an interrupted removal without deleting surviving files or duplicating Git registration', async () => {
    const meta = await createFixture('partial');
    const originalGit = vi.mocked(gitExec).getMockImplementation()!;
    const originalRm = fs.rm;
    const blockedRm = vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (String(target) === meta.path) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
      return originalRm(target, options);
    });
    vi.mocked(gitExec).mockImplementation(async (args, cwd, options) => {
      if (args.includes('remove') && args.includes(meta.path)) {
        await originalRm(path.join(meta.path, '.git'));
        await originalRm(path.join(meta.path, 'tracked.txt'));
        throw new Error('EBUSY');
      }
      return originalGit(args, cwd, options);
    });
    try {
      expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(false);
      expect((await readRecycleRecord(meta.path))?.phase).toBe('removing');
    } finally {
      blockedRm.mockRestore();
      vi.mocked(gitExec).mockImplementation(originalGit);
    }
    await fs.writeFile(path.join(meta.path, 'new-edit.txt'), 'late edit');
    expect(await restoreRecordedWorktree(meta.sessionId, meta.path)).toBe(false);
    expect(await fs.readFile(path.join(meta.path, 'new-edit.txt'), 'utf8')).toBe('late edit');
    await fs.unlink(path.join(meta.path, 'new-edit.txt'));
    expect(await restoreRecordedWorktree(meta.sessionId, meta.path)).toBe(true);
    expect(await fs.readFile(path.join(meta.path, 'draft.txt'), 'utf8')).toBe('partial contents\n');
    expect(await fs.readFile(path.join(meta.path, 'tracked.txt'), 'utf8')).toBe('base\n');
    const registered = (await git(repo, 'worktree', 'list', '--porcelain')).split('\n')
      .filter((line) => line.startsWith('worktree ') && path.resolve(line.slice(9)) === path.resolve(meta.path));
    expect(registered).toHaveLength(1);
  }, 30_000);

  it('rejects a corrupt encrypted archive from an older client before creating recovery files', async () => {
    const meta = await createFixture('corrupt');
    const legacyArchive = await createRecoveryArchive(meta.path, worktreeResourceId(await physicalWorktreeKey(meta.path)));
    expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
    const record = (await readRecycleRecord(meta.path))!;
    delete record.snapshot!.untracked;
    record.archive = legacyArchive;
    await writeRecycleRecord(record);
    const archive = path.join(state.root, 'worktree-recycle', record.archive.file);
    const bytes = await fs.readFile(archive);
    bytes[0] ^= 1;
    await fs.writeFile(archive, bytes);
    await expect(restoreRecordedWorktree(meta.sessionId, meta.path)).rejects.toThrow();
    await expect(fs.stat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await readRecycleRecord(meta.path))?.phase).toBe('removed');
  }, 30_000);

  it('retains the snapshot when write permission expires after registration and finishes on retry', async () => {
    const meta = await createFixture('hold-before-completion');
    expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
    const snapshot = (await readRecycleRecord(meta.path))!.snapshot!;
    const result = await restoreRecordedWorktreeWith(meta.sessionId, meta.path, {
      ...recoveryArchive,
      withRuntimeGuard: task => task(() => !state.registry.has(meta.sessionId)),
    });
    expect(result).toBe(false);
    expect((await readRecycleRecord(meta.path))?.phase).toBe('restoring');
    expect(await git(repo, 'rev-parse', snapshot.ref)).toBe(snapshot.commit);
    expect(await restoreRecordedWorktree(meta.sessionId, meta.path)).toBe(true);
    expect(await fs.readFile(path.join(meta.path, 'draft.txt'), 'utf8')).toBe('hold-before-completion contents\n');
    expect(await git(repo, 'for-each-ref', snapshot.ref)).toBe('');
  }, 30_000);

  it('preserves later edits and the snapshot when the original directory identity still matches', async () => {
    const meta = await createFixture('same-directory');
    const record = await newRecycleRecord(meta);
    record.directoryIdentity = formatDirectoryIdentity(await fs.lstat(meta.path, { bigint: true }));
    record.snapshot = await captureWorktreeContent(meta.path, `refs/cindy/worktree-recovery/${record.id}/original`, { includeUntracked: true });
    record.phase = 'snapshotted';
    await writeRecycleRecord(record);
    const draft = path.join(meta.path, 'draft.txt');
    await fs.writeFile(draft, 'later edits');
    expect(await restoreRecordedWorktree(meta.sessionId, meta.path)).toBe(false);
    expect(await fs.readFile(draft, 'utf8')).toBe('later edits');
    expect((await readRecycleRecord(meta.path))?.phase).toBe('snapshotted');
    expect(await git(repo, 'rev-parse', record.snapshot.ref)).toBe(record.snapshot.commit);
    await fs.writeFile(draft, 'same-directory contents\n');
    expect(await restoreRecordedWorktree(meta.sessionId, meta.path)).toBe(true);
  }, 30_000);

  it.each(['same', 'inode', 'birthtime', 'content'] as const)('recovers a present checkout with a rounded legacy identity: %s', async (change) => {
    const meta = await createFixture(`legacy-identity-${change}`);
    const record = await newRecycleRecord(meta);
    record.snapshot = await captureWorktreeContent(meta.path, `refs/cindy/worktree-recovery/${record.id}/legacy`, { includeUntracked: true });
    const lstat = fs.lstat;
    const actual = await lstat(meta.path, { bigint: true });
    const stat = Object.assign(Object.create(Object.getPrototypeOf(actual)), actual, {
      ino: 19_140_298_416_496_219n,
    }) as typeof actual;
    record.directoryIdentity = formatLegacyDirectoryIdentity(stat);
    record.phase = 'snapshotted';
    await writeRecycleRecord(record);
    if (change === 'content') await fs.writeFile(path.join(meta.path, 'draft.txt'), 'replacement bytes');
    const next = Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
      ino: stat.ino + (change === 'inode' ? 4n : change === 'content' ? 1n : 0n),
      birthtimeNs: stat.birthtimeNs + (change === 'birthtime' ? 1_000_000n : 0n),
    });
    const readIdentity = vi.spyOn(fs, 'lstat').mockImplementation(async (filename, options) =>
      filename === meta.path && options?.bigint ? next : lstat(filename, options));
    try {
      expect(await restoreRecordedWorktree(meta.sessionId, meta.path)).toBe(change === 'same');
      const current = await readRecycleRecord(meta.path);
      expect(current?.directoryIdentity).toBe(change === 'same' ? formatDirectoryIdentity(stat) : record.directoryIdentity);
      expect(current?.phase).toBe(change === 'same' ? 'restored' : 'snapshotted');
      if (change !== 'same') expect(await git(repo, 'rev-parse', record.snapshot.ref)).toBe(record.snapshot.commit);
    } finally {
      readIdentity.mockRestore();
    }
  }, 30_000);

  it('repairs a partial removal whose .git file points at deleted worktree metadata', async () => {
    const meta = await createFixture('dangling-link');
    const record = await newRecycleRecord(meta);
    record.snapshot = await captureWorktreeContent(meta.path, `refs/cindy/worktree-recovery/${record.id}/dangling`, { includeUntracked: true });
    const directory = await fs.lstat(meta.path, { bigint: true });
    record.directoryIdentity = formatDirectoryIdentity(directory);
    record.phase = 'removing';
    record.removingSince = Date.now();
    await writeRecycleRecord(record);
    await fs.rm(await git(meta.path, 'rev-parse', '--absolute-git-dir'), { recursive: true, force: true });
    await fs.rm(path.join(meta.path, 'draft.txt'));
    state.registry.delete(meta.sessionId);

    expect(await restoreRecordedWorktree(meta.sessionId, meta.path)).toBe(true);
    expect(await fs.readFile(path.join(meta.path, 'draft.txt'), 'utf8')).toBe('dangling-link contents\n');
    expect(await git(meta.path, 'rev-parse', 'HEAD')).toBe(record.snapshot.head);
  }, 30_000);

  it('drops its own snapshot ref when HEAD or the index moves during capture', async () => {
    const meta = await createFixture('moving-index');
    const mocked = vi.mocked(gitExec);
    const real = mocked.getMockImplementation()!;
    mocked.mockImplementation(async (args, cwd, options) => {
      const result = await real(args, cwd, options);
      if (args[0] === 'update-ref' && args[1]?.startsWith('refs/cindy/')) await git(meta.path, 'add', 'draft.txt');
      return result;
    });
    try {
      await expect(captureWorktreeContent(meta.path, 'refs/cindy/worktree-recovery/moving/index', { includeUntracked: true }))
        .rejects.toThrow('changed during snapshot');
    } finally {
      mocked.mockImplementation(real);
    }
    expect(await git(repo, 'for-each-ref', 'refs/cindy/worktree-recovery/moving/')).toBe('');
  }, 30_000);

  it('drops the pool checkpoint ref when the checkout changes before reuse', async () => {
    const meta = await createFixture('pool-checkpoint');
    const refsBefore = await git(repo, 'for-each-ref', 'refs/cindy/worktree-recovery/');
    const mocked = vi.mocked(gitExec);
    const real = mocked.getMockImplementation()!;
    mocked.mockImplementation(async (args, cwd, options) => {
      const result = await real(args, cwd, options);
      if (args[0] === 'update-ref' && args[1]?.startsWith('refs/cindy/')) {
        await fs.writeFile(path.join(meta.path, 'draft.txt'), 'edited after capture\n');
      }
      return result;
    });
    try {
      await expect(checkpointWorktreeForReuse(meta)).rejects.toThrow('pooled worktree changed before reuse');
    } finally {
      mocked.mockImplementation(real);
    }
    expect(await git(repo, 'for-each-ref', 'refs/cindy/worktree-recovery/')).toBe(refsBefore);
    expect(await fs.readFile(path.join(meta.path, 'draft.txt'), 'utf8')).toBe('edited after capture\n');
  }, 30_000);

  it('notices staging that happens while the full tree is compared', async () => {
    const meta = await createFixture('staged-meanwhile');
    const snapshot = await captureWorktreeContent(meta.path, 'refs/cindy/worktree-recovery/meanwhile/tree', { includeUntracked: true });
    expect(await worktreeContentMatches(meta.path, snapshot)).toBe(true);
    const mocked = vi.mocked(gitExec);
    const real = mocked.getMockImplementation()!;
    mocked.mockImplementation(async (args, cwd, options) => {
      if (args[0] === 'add' && args.includes('--all')) await git(meta.path, 'add', 'draft.txt');
      return real(args, cwd, options);
    });
    try {
      expect(await worktreeContentMatches(meta.path, snapshot)).toBe(false);
    } finally {
      mocked.mockImplementation(real);
    }
  }, 30_000);

  it('keeps a partially removed directory when an older client\'s archive no longer verifies', async () => {
    const meta = await createFixture('legacy-removing');
    const record = await newRecycleRecord(meta);
    record.snapshot = await captureWorktreeContent(meta.path, `refs/cindy/worktree-recovery/${record.id}/legacy`);
    record.archive = await createRecoveryArchive(meta.path, record.id);
    record.phase = 'removing';
    await writeRecycleRecord(record);
    await fs.rm(path.join(meta.path, 'draft.txt'));
    const archive = path.join(state.root, 'worktree-recycle', record.archive.file);
    const bytes = await fs.readFile(archive);
    bytes[0] ^= 1;
    await fs.writeFile(archive, bytes);

    expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(false);
    expect((await readRecycleRecord(meta.path))?.phase).toBe('removing');
    expect(await fs.readFile(path.join(meta.path, 'tracked.txt'), 'utf8')).toBe('base\n');
  }, 30_000);

  it('preserves earlier recovery history across reuse and never overwrites a newer occupant', async () => {
    const previous = await createFixture('history');
    expect(await recycleManagedWorktree(previous, { canRemove: async () => true })).toBe(true);
    await git(repo, 'worktree', 'add', '-b', 'cindy/successor', previous.path, 'main');
    await fs.writeFile(path.join(previous.path, 'draft.txt'), 'successor contents\n');
    const next = { ...previous, sessionId: 'successor', generation: 'successor-generation', branch: 'cindy/successor' };
    state.registry.set(next.sessionId, next);
    state.refs.push({ id: next.sessionId, status: 'archived', source: 'desktop', currentDatabase: true, workingDir: next.path, worktreePath: next.path });
    expect(await restoreRecordedWorktree(previous.sessionId, previous.path)).toBe(false);
    expect(await restoreWorktreeFromPlan(previous.sessionId, {
      status: { state: 'restorable', worktreePath: previous.path, hasSnapshot: true },
      parsed: { baseRepo: repo, name: previous.name },
      branch: previous.branch,
    }, restoreRecordedWorktreeOutcome)).toMatchObject({ ok: false, reason: 'in-use' });
    expect(await fs.readFile(path.join(next.path, 'draft.txt'), 'utf8')).toBe('successor contents\n');
    expect(await recycleManagedWorktree(next, { canRemove: async () => true })).toBe(true);
    expect((await readRecycleRecord(previous.path, previous.sessionId))?.generation).toBe(previous.generation);
    expect(await restoreRecordedWorktree(previous.sessionId, previous.path)).toBe(true);
    expect(await fs.readFile(path.join(previous.path, 'draft.txt'), 'utf8')).toBe('history contents\n');
  }, 30_000);

  it('resumes after a crash between recovery mkdir and directory identity journal', async () => {
    const meta = await createFixture('mkdir-crash');
    expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
    const record = (await readRecycleRecord(meta.path))!;
    record.phase = 'restoring';
    record.directoryIdentity = null;
    record.restoredGeneration = 'resume-generation';
    await writeRecycleRecord(record);
    await fs.mkdir(meta.path);
    expect(await restoreRecordedWorktree(meta.sessionId, meta.path)).toBe(true);
    expect((await readRecycleRecord(meta.path))?.phase).toBe('restored');
  }, 30_000);

  it('preserves conflicting copy artifacts and user edits when failed pool reuse cannot roll back', async () => {
    const meta = await createFixture('copy-conflict');
    meta.ephemeral = true;
    await fs.mkdir(path.join(meta.path, '.claude'));
    const conflictPath = path.join(meta.path, '.claude', 'config.txt');
    await fs.writeFile(conflictPath, 'original tracked config\n');
    await git(meta.path, 'add', '.');
    await git(meta.path, 'commit', '-m', 'old pool contents');
    const oldHead = await git(meta.path, 'rev-parse', 'HEAD');
    await fs.writeFile(path.join(meta.path, '.env'), 'original ignored bytes\n');
    const fallback = { ok: false, error: { kind: 'unknown', message: 'fresh creation unavailable' } };
    managerMocks.create.mockResolvedValueOnce(fallback);
    managerMocks.copy.mockImplementationOnce(async (_repo: string, worktree: string) => {
      await fs.mkdir(path.join(worktree, '.claude'));
      await fs.writeFile(path.join(worktree, '.claude', 'config.txt'), 'partial copy\n');
      await fs.writeFile(path.join(worktree, 'late-user-edit.txt'), 'new user bytes\n');
      throw new Error('copy interrupted');
    });
    const req = { sessionId: 'copy-next', name: 'copy-next', baseRepo: repo, sourceBranch: 'main', ephemeral: true };
    const ownerId = 'worktree-recovery-test';
    meta.ownerStamp = { dataOwnerId: ownerId };
    commitVolatileAppSession('cloud', ownerId, true);
    try {
      expect(await releaseWorktree(meta.sessionId)).toBe('pooled');
      expect(await acquireWorktree(req)).toEqual(fallback);
      expect(managerMocks.copy).toHaveBeenCalledWith(repo, meta.path);
      expect(managerMocks.create).toHaveBeenCalledWith(req);
      expect(await git(meta.path, 'symbolic-ref', 'HEAD')).toBe('refs/heads/cindy/copy-next');
      expect(await git(repo, 'rev-parse', meta.branch)).toBe(oldHead);
      expect(state.registry.get(meta.sessionId)).toEqual(meta);
      expect(state.registry.has(req.sessionId)).toBe(false);
      const record = (await readRecycleRecord(meta.path, meta.sessionId))!;
      expect(record.phase).toBe('removed');
      expect(record.generation).toBe(meta.generation);
      expect(await git(repo, 'rev-parse', record.snapshot!.ref)).toBe(record.snapshot!.commit);
      expect(record.archive).toBeUndefined();
      expect(await git(repo, 'show', `${record.snapshot!.commit}:.claude/config.txt`)).toBe('original tracked config');
      expect(await restoreRecordedWorktree(meta.sessionId, meta.path)).toBe(false);
      expect(await fs.readFile(conflictPath, 'utf8')).toBe('partial copy\n');
      expect(await fs.readFile(path.join(meta.path, 'late-user-edit.txt'), 'utf8')).toBe('new user bytes\n');
    } finally {
      commitVolatileAppSession('signed-out', null, true);
      parkAll();
      managerMocks.copy.mockReset();
      managerMocks.create.mockReset();
    }
  }, 30_000);

  it('preserves submodule-only commits whose Git objects lie outside the archived directory', async () => {
    const origin = path.join(state.root, 'child-origin');
    await fs.mkdir(origin);
    await git(origin, 'init', '-b', 'main');
    await git(origin, 'config', 'user.name', 'Recovery Test');
    await git(origin, 'config', 'user.email', 'recovery-test@localhost');
    await fs.writeFile(path.join(origin, 'child.txt'), 'base\n');
    await git(origin, 'add', '.'); await git(origin, 'commit', '-m', 'child fixture');
    const meta = await createFixture('submodule');
    await git(meta.path, '-c', 'protocol.file.allow=always', 'submodule', 'add', origin, 'child');
    await git(meta.path, 'commit', '-am', 'add child');
    const child = path.join(meta.path, 'child');
    await git(child, 'config', 'user.name', 'Recovery Test');
    await git(child, 'config', 'user.email', 'recovery-test@localhost');
    await fs.writeFile(path.join(child, 'child.txt'), 'child-only work\n');
    await git(child, 'commit', '-am', 'child-only commit');
    const childHead = await git(child, 'rev-parse', 'HEAD');
    expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(false);
    expect(state.registry.has(meta.sessionId)).toBe(true);
    expect(await git(child, 'rev-parse', 'HEAD')).toBe(childHead);
    expect(await fs.readFile(path.join(child, 'child.txt'), 'utf8')).toBe('child-only work\n');
    const paused = (await readRecycleRecord(meta.path))!;
    expect(paused.archive).toBeUndefined();
    expect(paused.reason).toBe('submodule-unsupported');
    expect(paused.retryPolicy?.state).toBe('paused');
    expect(paused.attempts).toBe(1);
  }, 30_000);

  it('recycles and restores a worktree with an uninitialized submodule placeholder', async () => {
    const childOrigin = path.join(state.root, 'uninit-child-origin');
    await fs.mkdir(childOrigin);
    await git(childOrigin, 'init', '-b', 'main');
    await git(childOrigin, 'config', 'user.name', 'Recovery Test');
    await git(childOrigin, 'config', 'user.email', 'recovery-test@localhost');
    await fs.writeFile(path.join(childOrigin, 'child.txt'), 'child base\n');
    await git(childOrigin, 'add', '.');
    await git(childOrigin, 'commit', '-m', 'child base');

    const parentRepo = path.join(state.root, 'uninit-submodule-repo');
    await fs.mkdir(parentRepo);
    await git(parentRepo, 'init', '-b', 'main');
    await git(parentRepo, 'config', 'user.name', 'Recovery Test');
    await git(parentRepo, 'config', 'user.email', 'recovery-test@localhost');
    await git(parentRepo, 'config', 'core.autocrlf', 'false');
    await fs.writeFile(path.join(parentRepo, 'app.txt'), 'v1\n');
    await git(parentRepo, 'add', '.');
    await git(parentRepo, 'commit', '-m', 'base');
    await git(parentRepo, '-c', 'protocol.file.allow=always', 'submodule', 'add', childOrigin, 'vendor/sub');
    await git(parentRepo, 'commit', '-m', 'declare submodule');

    const wtPath = path.join(parentRepo, '.cindy-worktrees', 'uninit-sub');
    await fs.mkdir(path.dirname(wtPath), { recursive: true });
    await git(parentRepo, 'worktree', 'add', '-b', 'cindy/uninit-sub', wtPath, 'main');
    await fs.writeFile(path.join(wtPath, 'app.txt'), 'v2\n');
    await fs.writeFile(path.join(wtPath, 'notes.txt'), 'untracked\n');
    expect(await fs.readdir(path.join(wtPath, 'vendor', 'sub'))).toEqual([]);

    const meta: WorktreeMeta = {
      sessionId: 'uninit-sub-session',
      name: 'uninit-sub',
      path: wtPath,
      baseRepo: parentRepo,
      branch: 'cindy/uninit-sub',
      sourceBranch: 'main',
      createdAt: '2026-11-30T00:00:00Z',
      generation: randomUUID(),
    };
    state.registry.set(meta.sessionId, meta);
    const expectedGitlink = await git(wtPath, 'ls-files', '--stage', 'vendor/sub');
    expect(expectedGitlink.startsWith('160000 ')).toBe(true);

    expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
    await expect(fs.stat(wtPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await readRecycleRecord(wtPath))?.phase).toBe('removed');

    expect(await restoreRecordedWorktree(meta.sessionId, wtPath)).toBe(true);
    expect(await fs.readFile(path.join(wtPath, 'app.txt'), 'utf8')).toBe('v2\n');
    expect(await fs.readFile(path.join(wtPath, 'notes.txt'), 'utf8')).toBe('untracked\n');
    expect(await git(wtPath, 'ls-files', '--stage', 'vendor/sub')).toBe(expectedGitlink);
    expect(await fs.readdir(path.join(wtPath, 'vendor', 'sub'))).toEqual([]);
  }, 30_000);

  it('recycles and restores a sparse-checkout worktree with untracked files outside the sparse rules', async () => {
    const sparseRepo = path.join(state.root, 'sparse-repo');
    await fs.mkdir(path.join(sparseRepo, 'included'), { recursive: true });
    await fs.mkdir(path.join(sparseRepo, 'excluded'), { recursive: true });
    await git(sparseRepo, 'init', '-b', 'main');
    await git(sparseRepo, 'config', 'user.name', 'Recovery Test');
    await git(sparseRepo, 'config', 'user.email', 'recovery-test@localhost');
    await git(sparseRepo, 'config', 'core.autocrlf', 'false');
    await fs.writeFile(path.join(sparseRepo, 'root.txt'), 'root\n');
    await fs.writeFile(path.join(sparseRepo, 'included', 'a.txt'), 'included\n');
    await fs.writeFile(path.join(sparseRepo, 'excluded', 'b.txt'), 'excluded\n');
    await git(sparseRepo, 'add', '.');
    await git(sparseRepo, 'commit', '-m', 'base');
    await git(sparseRepo, 'sparse-checkout', 'set', '--no-cone', '/*', '!/*/', '/included/');

    const wtPath = path.join(sparseRepo, '.cindy-worktrees', 'sparse-wt');
    await fs.mkdir(path.dirname(wtPath), { recursive: true });
    await git(sparseRepo, 'worktree', 'add', '-b', 'cindy/sparse-wt', wtPath, 'main');
    await expect(fs.stat(path.join(wtPath, 'excluded', 'b.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    await fs.mkdir(path.join(wtPath, 'tmp'), { recursive: true });
    await fs.writeFile(path.join(wtPath, 'tmp', 'pr-info.json'), '{"number":758}\n');

    const meta: WorktreeMeta = {
      sessionId: 'sparse-wt-session',
      name: 'sparse-wt',
      path: wtPath,
      baseRepo: sparseRepo,
      branch: 'cindy/sparse-wt',
      sourceBranch: 'main',
      createdAt: '2026-11-30T00:00:00Z',
      generation: randomUUID(),
    };
    state.registry.set(meta.sessionId, meta);

    const recycled = await recycleManagedWorktree(meta, { canRemove: async () => true });
    expect({ recycled, record: await readRecycleRecord(wtPath) }).toMatchObject({ recycled: true });
    await expect(fs.stat(wtPath)).rejects.toMatchObject({ code: 'ENOENT' });
    const removed = (await readRecycleRecord(wtPath))!;
    expect(removed.phase).toBe('removed');
    const treeEntries = (await git(sparseRepo, 'ls-tree', '-r', '--name-only', removed.snapshot!.tree)).split(/\r?\n/);
    expect(treeEntries).toContain('excluded/b.txt');
    expect(treeEntries).toContain('tmp/pr-info.json');

    expect(await restoreRecordedWorktree(meta.sessionId, wtPath)).toBe(true);
    expect(await fs.readFile(path.join(wtPath, 'tmp', 'pr-info.json'), 'utf8')).toBe('{"number":758}\n');
    expect(await fs.readFile(path.join(wtPath, 'included', 'a.txt'), 'utf8')).toBe('included\n');
  }, 30_000);

  it('captures racily clean same-second same-size edits when snapshotting with a temporary index', async () => {
    const meta = await createFixture('racy-same-size');
    await git(meta.path, 'config', 'core.trustctime', 'false');
    await fs.rm(path.join(meta.path, 'draft.txt'));
    const tracked = path.join(meta.path, 'tracked.txt');
    const indexPath = await git(meta.path, 'rev-parse', '--path-format=absolute', '--git-path', 'index');
    const pastSec = Math.floor(Date.now() / 1000) - 5;
    await fs.utimes(tracked, pastSec, pastSec);
    await git(meta.path, 'update-index', '--refresh');
    await fs.utimes(indexPath, pastSec, pastSec);
    await fs.writeFile(tracked, 'edit\n');
    await fs.utimes(tracked, pastSec, pastSec);

    expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
    expect(await restoreRecordedWorktree(meta.sessionId, meta.path)).toBe(true);
    expect(await fs.readFile(tracked, 'utf8')).toBe('edit\n');
  }, 30_000);

  it('snapshots, recycles, and losslessly restores unresolved UU merge conflicts across Git GC', async () => {
    await git(repo, 'branch', 'conflict-other', 'main');
    const otherWt = path.join(state.root, 'conflict-other-wt');
    await git(repo, 'worktree', 'add', otherWt, 'conflict-other');
    await fs.writeFile(path.join(otherWt, 'tracked.txt'), 'other side\n');
    await fs.writeFile(path.join(otherWt, '中文 空格.txt'), 'theirs unicode\n');
    await git(otherWt, 'add', '.');
    await git(otherWt, 'commit', '-m', 'other side');
    const otherHead = await git(otherWt, 'rev-parse', 'HEAD');
    await git(repo, 'worktree', 'remove', '--force', otherWt);

    const initial = await createFixture('merge-conflict');
    await fs.rm(path.join(initial.path, 'draft.txt'));
    expect(await recycleManagedWorktree(initial, { canRemove: async () => true })).toBe(true);
    expect(await restoreRecordedWorktree(initial.sessionId, initial.path)).toBe(true);
    const meta = state.registry.get(initial.sessionId)!;
    await fs.writeFile(path.join(meta.path, 'draft.txt'), 'merge-conflict contents\n');
    await fs.writeFile(path.join(meta.path, 'tracked.txt'), 'worktree side\n');
    await fs.writeFile(path.join(meta.path, '中文 空格.txt'), 'ours unicode\n');
    const stashPath = path.join(meta.path, 'pre-merge.txt');
    await fs.writeFile(stashPath, 'committed before merge\n');
    await git(meta.path, 'add', 'tracked.txt', '中文 空格.txt', 'pre-merge.txt');
    await git(meta.path, 'commit', '-m', 'worktree side');
    const oursHead = await git(meta.path, 'rev-parse', 'HEAD');
    await fs.writeFile(stashPath, 'uncommitted before merge\n');
    await expect(git(meta.path, 'merge', '--autostash', 'conflict-other')).rejects.toThrow();
    const mergeStash = await git(meta.path, 'rev-parse', 'MERGE_AUTOSTASH');

    expect(await getRemovalPreview(meta.sessionId)).toEqual({
      hasWorktree: true, dirty: true, state: 'git-operation', canDiscardChanges: true,
    });

    const originalMarkers = await fs.readFile(path.join(meta.path, 'tracked.txt'), 'utf8');
    const originalUnmerged = await git(meta.path, 'ls-files', '--unmerged');
    const origGitDir = await git(meta.path, 'rev-parse', '--path-format=absolute', '--git-dir');
    const originalMergeMsg = await fs.readFile(path.join(origGitDir, 'MERGE_MSG'), 'utf8');
    expect(originalMarkers).toContain('<<<<<<<');

    await requestWorktreeRecycle(meta.sessionId);
    expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
    await expect(fs.stat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
    const removed = (await readRecycleRecord(meta.path))!;
    expect(removed.phase).toBe('removed');
    expect(removed.snapshot?.conflictTree).toMatch(/^[a-f0-9]{40,64}$/);
    expect(state.registry.has(meta.sessionId)).toBe(false);

    await git(repo, 'branch', '-D', 'conflict-other');
    await git(repo, 'gc', '--prune=now');

    expect(await restoreRecordedWorktree(meta.sessionId, meta.path)).toBe(true);
    expect(await git(meta.path, 'rev-parse', 'MERGE_AUTOSTASH')).toBe(mergeStash);
    expect(await fs.readFile(path.join(meta.path, 'tracked.txt'), 'utf8')).toBe(originalMarkers);
    expect(await fs.readFile(path.join(meta.path, 'draft.txt'), 'utf8')).toBe('merge-conflict contents\n');
    expect(await git(meta.path, 'ls-files', '--unmerged')).toBe(originalUnmerged);
    const restoredGitDir = await git(meta.path, 'rev-parse', '--path-format=absolute', '--git-dir');
    expect((await fs.readFile(path.join(restoredGitDir, 'MERGE_HEAD'), 'utf8')).trim()).toBe(otherHead);
    expect(await fs.readFile(path.join(restoredGitDir, 'MERGE_MSG'), 'utf8')).toBe(originalMergeMsg);
    expect((await fs.stat(path.join(restoredGitDir, 'MERGE_MODE'))).size).toBe(0);

    await fs.writeFile(path.join(meta.path, 'tracked.txt'), 'resolved\n');
    await fs.writeFile(path.join(meta.path, '中文 空格.txt'), 'resolved unicode\n');
    await git(meta.path, 'add', 'tracked.txt', '中文 空格.txt');
    await git(meta.path, 'commit', '--no-edit');
    expect(await fs.readFile(stashPath, 'utf8')).toBe('uncommitted before merge\n');
    const parents = (await git(meta.path, 'rev-list', '--parents', '-n', '1', 'HEAD')).split(' ').slice(1);
    expect(parents).toEqual([oursHead, otherHead]);
  }, 30_000);

  it('recycles and restores mid-rebase and mid-cherry-pick conflicts with mutation detection', async () => {
    const rebaseOther = path.join(state.root, 'rebase-other-wt');
    await git(repo, 'worktree', 'add', '-b', 'rebase-base', rebaseOther, 'main');
    await fs.writeFile(path.join(rebaseOther, 'tracked.txt'), 'rebase upstream\n');
    await git(rebaseOther, 'commit', '-am', 'rebase upstream');
    await git(repo, 'worktree', 'remove', '--force', rebaseOther);
    try {
      const rebaseMeta = await createFixture('rebase-conflict');
      await fs.rm(path.join(rebaseMeta.path, 'draft.txt'));
      await fs.writeFile(path.join(rebaseMeta.path, 'tracked.txt'), 'rebase local\n');
      const stashPath = path.join(rebaseMeta.path, 'pre-rebase.txt');
      await fs.writeFile(stashPath, 'committed before rebase\n');
      await git(rebaseMeta.path, 'add', 'tracked.txt', 'pre-rebase.txt');
      await git(rebaseMeta.path, 'commit', '-m', 'rebase local');
      await fs.writeFile(stashPath, 'uncommitted before rebase\n');
      await expect(git(rebaseMeta.path, 'rebase', '--rebase-merges', '--autostash', 'rebase-base')).rejects.toThrow();
      const onto = await git(rebaseMeta.path, 'rev-parse', 'refs/rewritten/onto');
      const sideCommit = await git(rebaseMeta.path, 'commit-tree', 'HEAD^{tree}', '-m', 'temporary rebase label');
      await git(rebaseMeta.path, 'update-ref', 'refs/rewritten/side', sideCommit);

      expect(await recycleManagedWorktree(rebaseMeta, { canRemove: async () => true })).toBe(true);
      await expect(fs.stat(rebaseMeta.path)).rejects.toMatchObject({ code: 'ENOENT' });
      await git(repo, 'gc', '--prune=now');

      expect(await restoreRecordedWorktree(rebaseMeta.sessionId, rebaseMeta.path)).toBe(true);
      expect(await git(rebaseMeta.path, 'rev-parse', 'refs/rewritten/onto')).toBe(onto);
      expect(await git(rebaseMeta.path, 'cat-file', '-t', 'refs/rewritten/side')).toBe('commit');
      expect(await git(rebaseMeta.path, 'rev-parse', 'refs/rewritten/side')).toBe(sideCommit);
      expect(await git(rebaseMeta.path, 'ls-files', '--unmerged')).not.toBe('');
      await fs.writeFile(path.join(rebaseMeta.path, 'tracked.txt'), 'rebase resolved\n');
      await git(rebaseMeta.path, 'add', 'tracked.txt');
      await exec('git', ['rebase', '--continue'], {
        cwd: rebaseMeta.path,
        windowsHide: true,
        env: { ...process.env, GIT_EDITOR: 'true', GIT_CONFIG_GLOBAL: path.join(state.root, 'git-global'), GIT_CONFIG_NOSYSTEM: '1' },
      });
      expect(await git(rebaseMeta.path, 'symbolic-ref', 'HEAD')).toBe(`refs/heads/${rebaseMeta.branch}`);
      expect(await fs.readFile(path.join(rebaseMeta.path, 'tracked.txt'), 'utf8')).toBe('rebase resolved\n');
      expect(await fs.readFile(stashPath, 'utf8')).toBe('uncommitted before rebase\n');

      const cpMeta = await createFixture('cherry-pick-conflict');
      await fs.rm(path.join(cpMeta.path, 'draft.txt'));
      await fs.writeFile(path.join(cpMeta.path, 'tracked.txt'), 'cp local\n');
      await git(cpMeta.path, 'commit', '-am', 'cp local');
      const cpBaseHead = await git(cpMeta.path, 'rev-parse', 'HEAD');
      await expect(git(cpMeta.path, 'cherry-pick', 'rebase-base')).rejects.toThrow();

      const snap = await captureWorktreeContent(cpMeta.path, 'refs/cindy/worktree-recovery/cp-check/1', {
        includeUntracked: true,
        captureConflictState: true,
      });
      expect(await worktreeContentMatches(cpMeta.path, snap)).toBe(true);
      const cpGitDir = await git(cpMeta.path, 'rev-parse', '--path-format=absolute', '--git-dir');
      const origMsg = await fs.readFile(path.join(cpGitDir, 'MERGE_MSG'), 'utf8');
      await fs.writeFile(path.join(cpGitDir, 'MERGE_MSG'), `${origMsg}\nedited\n`);
      expect(await worktreeContentMatches(cpMeta.path, snap)).toBe(false);
      await fs.writeFile(path.join(cpGitDir, 'MERGE_MSG'), origMsg);
      await git(repo, 'update-ref', '-d', snap.ref, snap.commit);

      expect(await recycleManagedWorktree(cpMeta, { canRemove: async () => true })).toBe(true);
      expect(await restoreRecordedWorktree(cpMeta.sessionId, cpMeta.path)).toBe(true);
      await git(cpMeta.path, 'cherry-pick', '--abort');
      expect(await git(cpMeta.path, 'rev-parse', 'HEAD')).toBe(cpBaseHead);
      expect(await fs.readFile(path.join(cpMeta.path, 'tracked.txt'), 'utf8')).toBe('cp local\n');
    } finally {
      await git(repo, 'branch', '-D', 'rebase-base').catch(() => undefined);
    }
  }, 30_000);

  it('handles Multibox conflict restore, clean-tree merge preview/discard, and corrupt MERGE_HEAD safety valve', async () => {
    const mergeOther = path.join(state.root, 'merge-other-wt');
    await git(repo, 'worktree', 'add', '-b', 'merge-other', mergeOther, 'main');
    await fs.writeFile(path.join(mergeOther, 'tracked.txt'), 'merge upstream\n');
    await git(mergeOther, 'commit', '-am', 'merge upstream');
    await git(repo, 'worktree', 'remove', '--force', mergeOther);
    try {
      const noCommitMeta = await createFixture('merge-no-commit');
      await fs.rm(path.join(noCommitMeta.path, 'draft.txt'));
      await fs.writeFile(path.join(noCommitMeta.path, 'tracked.txt'), 'merge upstream\n');
      await git(noCommitMeta.path, 'commit', '-am', 'same content');
      await git(noCommitMeta.path, 'merge', '--no-commit', '--no-ff', 'merge-other');
      expect(await getRemovalPreview(noCommitMeta.sessionId)).toEqual({
        hasWorktree: true, dirty: true, state: 'git-operation', canDiscardChanges: true,
      });
      await requestWorktreeRecycle(noCommitMeta.sessionId, [noCommitMeta.path]);
      await requestWorktreeRecycle(noCommitMeta.sessionId, [noCommitMeta.path], true);
      expect(await recycleManagedWorktree(noCommitMeta, { canRemove: async () => true })).toBe(true);
      const discarded = (await readRecycleRecord(noCommitMeta.path))!;
      expect(discarded.phase).toBe('removed');
      expect(discarded.snapshot).toBeUndefined();
      expect(discarded.discardedSnapshot).toBeDefined();

      const multiboxConfig = path.join(repo, '.multibox.toml');
      await fs.writeFile(multiboxConfig, '[carry]\nextra = ["ignored/"]\n');
      try {
        const mbMeta = await createFixture('multibox-merge-conflict');
        await fs.rm(path.join(mbMeta.path, 'draft.txt'));
        await fs.writeFile(path.join(mbMeta.path, 'tracked.txt'), 'mb local\n');
        await git(mbMeta.path, 'commit', '-am', 'mb local');
        const mbHead = await git(mbMeta.path, 'rev-parse', 'HEAD');
        await expect(git(mbMeta.path, 'merge', 'merge-other')).rejects.toThrow();

        expect(await recycleManagedWorktree(mbMeta, { canRemove: async () => true })).toBe(true);
        await expect(fs.stat(mbMeta.path)).rejects.toMatchObject({ code: 'ENOENT' });
        expect(await restoreRecordedWorktree(mbMeta.sessionId, mbMeta.path)).toBe(true);
        expect(await git(mbMeta.path, 'symbolic-ref', 'HEAD')).toBe(`refs/heads/${mbMeta.branch}`);
        expect(await git(mbMeta.path, 'ls-files', '--unmerged')).not.toBe('');
        await git(mbMeta.path, 'merge', '--abort');
        expect(await git(mbMeta.path, 'rev-parse', 'HEAD')).toBe(mbHead);
        expect(await fs.readFile(path.join(mbMeta.path, 'tracked.txt'), 'utf8')).toBe('mb local\n');
      } finally {
        await fs.rm(multiboxConfig, { force: true });
      }

      const corruptMeta = await createFixture('corrupt-merge-head');
      const corruptGitDir = await git(corruptMeta.path, 'rev-parse', '--path-format=absolute', '--git-dir');
      await fs.mkdir(path.join(corruptGitDir, 'MERGE_HEAD'));
      expect(await recycleManagedWorktree(corruptMeta, { canRemove: async () => true })).toBe(false);
      const paused = (await readRecycleRecord(corruptMeta.path))!;
      expect(paused.reason).toBe('unmerged-conflict');
      expect(paused.retryPolicy?.state).toBe('paused');
      await fs.rm(path.join(corruptGitDir, 'MERGE_HEAD'), { recursive: true, force: true });
    } finally {
      await git(repo, 'branch', '-D', 'merge-other').catch(() => undefined);
    }
  }, 30_000);

  it('replaces clean synthetic recovery commit with a HEAD pin and CAS-deletes zero-commit managed branch', async () => {
    const meta = await createFixture('clean-zero-commit');
    await fs.rm(path.join(meta.path, 'draft.txt'));
    const head = await git(meta.path, 'rev-parse', 'HEAD');

    expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
    await expect(fs.stat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(git(repo, 'show-ref', '--verify', '--quiet', `refs/heads/${meta.branch}`)).rejects.toThrow();
    const record = (await readRecycleRecord(meta.path))!;
    expect(record.phase).toBe('removed');
    expect(record.snapshot).toMatchObject({ head, commit: head, untracked: true });
    expect(record.snapshot?.ref).toMatch(/^refs\/cindy\/worktree-recovery\/.*-head$/);
    expect(await git(repo, 'rev-parse', record.snapshot!.ref)).toBe(head);
    expect(record.discardedSnapshot?.ref).toMatch(/^refs\/cindy\/worktree-recovery\//);
    await expect(git(repo, 'show-ref', '--verify', '--quiet', record.discardedSnapshot!.ref)).rejects.toThrow();

    await git(repo, 'update-ref', record.discardedSnapshot!.ref, record.discardedSnapshot!.commit);
    await releaseObsoleteRecoverySnapshots(async () => []);
    expect(await git(repo, 'for-each-ref', record.discardedSnapshot!.ref)).toBe('');
    expect(await git(repo, 'rev-parse', record.snapshot!.ref)).toBe(head);

    expect(await restoreRecordedWorktree(meta.sessionId, meta.path)).toBe(true);
    expect(await git(meta.path, 'symbolic-ref', 'HEAD')).toBe(`refs/heads/${meta.branch}`);
    expect(await git(meta.path, 'rev-parse', 'HEAD')).toBe(head);
    expect(await fs.readFile(path.join(meta.path, 'tracked.txt'), 'utf8')).toBe('base\n');
    const restored = (await readRecycleRecord(meta.path, meta.sessionId))!;
    expect(restored.phase).toBe('restored');
    await writeRecycleRecord({ ...restored, phase: 'restoring', discardedSnapshot: record.discardedSnapshot });
    expect(await restoreRecordedWorktree(meta.sessionId, meta.path)).toBe(true);
    await requestWorktreeRecycle(meta.sessionId, [meta.path]);
    expect((await readRecycleRecord(meta.path))?.generation).toBe(restored.restoredGeneration);
    expect(await recycleManagedWorktree(state.registry.get(meta.sessionId)!, { canRemove: async () => true })).toBe(true);
    await expect(fs.stat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 30_000);

  it('pins a clean unique HEAD even if its branch later disappears', async () => {
    const meta = await createFixture('clean-unique-commit');
    await fs.rm(path.join(meta.path, 'draft.txt'));
    await fs.writeFile(path.join(meta.path, 'unique.txt'), 'unique commit\n');
    await git(meta.path, 'add', 'unique.txt');
    await git(meta.path, 'commit', '-m', 'unique work');
    const uniqueHead = await git(meta.path, 'rev-parse', 'HEAD');

    expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
    expect(await git(repo, 'rev-parse', `refs/heads/${meta.branch}`)).toBe(uniqueHead);
    const record = (await readRecycleRecord(meta.path))!;
    expect(record.snapshot).toMatchObject({ head: uniqueHead, commit: uniqueHead });
    expect(await git(repo, 'rev-parse', record.snapshot!.ref)).toBe(uniqueHead);
    await expect(git(repo, 'show-ref', '--verify', '--quiet', record.discardedSnapshot!.ref)).rejects.toThrow();
    await git(repo, 'branch', '-D', meta.branch);
    await git(repo, 'gc', '--prune=now');
    expect(await restoreRecordedWorktree(meta.sessionId, meta.path)).toBe(true);
    expect(await git(meta.path, 'rev-parse', 'HEAD')).toBe(uniqueHead);
  }, 30_000);

  it('treats completed rebase orphan REBASE_HEAD as clean in preview while preserving it across recycle, GC, and restore', async () => {
    const baseBranch = 'orphan-rebase-base';
    const otherWt = path.join(state.root, 'orphan-rebase-other');
    await git(repo, 'worktree', 'add', '-b', baseBranch, otherWt, 'main');
    await fs.writeFile(path.join(otherWt, 'tracked.txt'), 'upstream-v2\n');
    await git(otherWt, 'commit', '-am', 'upstream v2');
    await git(repo, 'worktree', 'remove', '--force', otherWt);

    try {
      const meta = await createFixture('orphan-rebase-head');
      await fs.rm(path.join(meta.path, 'draft.txt'));
      await fs.writeFile(path.join(meta.path, 'tracked.txt'), 'local-v2\n');
      await git(meta.path, 'commit', '-am', 'local v2');
      const preRebaseHead = await git(meta.path, 'rev-parse', 'HEAD');

      await expect(git(meta.path, 'rebase', baseBranch)).rejects.toThrow();
      await fs.writeFile(path.join(meta.path, 'tracked.txt'), 'resolved-v2\n');
      await git(meta.path, 'add', 'tracked.txt');
      await git(meta.path, '-c', 'core.editor=true', 'rebase', '--continue');

      const gitDir = await git(meta.path, 'rev-parse', '--path-format=absolute', '--git-dir');
      const rebaseHeadPath = path.join(gitDir, 'REBASE_HEAD');
      const rebaseHeadBefore = await fs.readFile(rebaseHeadPath, 'utf8').catch(async () => {
        await fs.writeFile(rebaseHeadPath, `${preRebaseHead}\n`);
        return `${preRebaseHead}\n`;
      });
      expect(rebaseHeadBefore.trim()).toBe(preRebaseHead);
      await expect(fs.lstat(path.join(gitDir, 'rebase-merge'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await git(meta.path, 'status', '--porcelain')).toBe('');

      expect(await getRemovalPreview(meta.sessionId)).toEqual({
        hasWorktree: true,
        dirty: false,
        state: 'clean',
        orphanRebaseHead: true,
      });
      expect(await fs.readFile(rebaseHeadPath, 'utf8')).toBe(rebaseHeadBefore);

      expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
      await expect(fs.stat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
      const removed = (await readRecycleRecord(meta.path))!;
      expect(removed.snapshot?.conflictTree).toMatch(/^[a-f0-9]{40,64}$/);

      await git(repo, 'reflog', 'expire', '--expire=now', '--all');
      await git(repo, 'gc', '--prune=now');
      expect(await git(repo, 'cat-file', '-t', preRebaseHead)).toBe('commit');

      expect(await restoreRecordedWorktree(meta.sessionId, meta.path)).toBe(true);
      const restoredGitDir = await git(meta.path, 'rev-parse', '--path-format=absolute', '--git-dir');
      expect(await fs.readFile(path.join(restoredGitDir, 'REBASE_HEAD'), 'utf8')).toBe(rebaseHeadBefore);
      expect(await fs.readFile(path.join(meta.path, 'tracked.txt'), 'utf8')).toBe('resolved-v2\n');
    } finally {
      await git(repo, 'branch', '-D', baseBranch).catch(() => undefined);
    }
  }, 30_000);

  it('protects a clean-tree paused interactive rebase and bounds a stalling git status with process-tree cleanup', async () => {
    const meta = await createFixture('paused-rebase-and-timeout');
    await fs.rm(path.join(meta.path, 'draft.txt'));
    await fs.writeFile(path.join(meta.path, 'tracked.txt'), 'editable commit\n');
    await git(meta.path, 'commit', '-am', 'editable commit');

    const seqScript = path.join(state.root, 'seq-edit.mjs');
    await fs.writeFile(
      seqScript,
      'import fs from "node:fs"; const p = process.argv[2]; fs.writeFileSync(p, fs.readFileSync(p, "utf8").replace(/^pick\\b/m, "edit"));\n',
    );
    const seqEditor = `"${process.execPath.replace(/\\/g, '/')}" "${seqScript.replace(/\\/g, '/')}"`;
    await gitExec(['rebase', '-i', 'HEAD~1'], meta.path, {
      extraEnv: { GIT_SEQUENCE_EDITOR: seqEditor },
    });
    expect(await git(meta.path, 'status', '--porcelain')).toBe('');
    expect(await getRemovalPreview(meta.sessionId)).toEqual({
      hasWorktree: true,
      dirty: true,
      state: 'git-operation',
      canDiscardChanges: true,
    });
    await git(meta.path, 'rebase', '--continue');

    const pidFile = path.join(state.root, 'stalled-filter.pid');
    const stallScript = path.join(state.root, 'stall-filter.mjs');
    const gitattributesPath = path.join(meta.path, '.gitattributes');
    await fs.writeFile(
      stallScript,
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); process.stdin.resume(); setTimeout(() => {}, 30000);\n`,
    );
    const stallFilterCmd = `"${process.execPath.replace(/\\/g, '/')}" "${stallScript.replace(/\\/g, '/')}"`;
    const trackedPath = path.join(meta.path, 'tracked.txt');
    const pastTime = new Date(Date.now() - 120_000);
    await fs.writeFile(gitattributesPath, 'tracked.txt filter=stall\n');
    await git(meta.path, 'config', '--local', 'filter.stall.clean', stallFilterCmd);
    await fs.utimes(trackedPath, pastTime, pastTime);
    try {
      const startedAt = performance.now();
      const preview = await getRemovalPreview(meta.sessionId, { budgetMs: 300 });
      const elapsedMs = performance.now() - startedAt;
      expect(preview).toEqual({
        hasWorktree: true,
        dirty: true,
        state: 'timed-out',
      });
      expect(elapsedMs).toBeLessThan(10_000);
      expect(syncFs.existsSync(pidFile)).toBe(true);
      const helperPid = Number(syncFs.readFileSync(pidFile, 'utf8').trim());
      expect(Number.isFinite(helperPid)).toBe(true);
      let alive = true;
      try { process.kill(helperPid, 0); } catch { alive = false; }
      expect(alive).toBe(false);
    } finally {
      await git(meta.path, 'config', '--local', '--unset', 'filter.stall.clean').catch(() => undefined);
      await fs.rm(gitattributesPath, { force: true }).catch(() => undefined);
    }
  }, 30_000);

  it('restores a recycled worktree when passive non-owning tasks share its workingDir, while still blocking active leases and owning tasks', async () => {
    const meta = await createFixture('shared-passive-deadlock');
    expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
    await expect(fs.stat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });

    const passiveA = {
      id: 'follow-pr-2377',
      status: 'active',
      source: 'desktop',
      currentDatabase: true,
      workingDir: meta.path,
      worktreePath: null,
    };
    const passiveB = {
      id: 'follow-pr-2380',
      status: 'active',
      source: 'desktop',
      currentDatabase: true,
      workingDir: meta.path,
      worktreePath: null,
    };
    const otherDbRef = {
      id: 'other-profile-task',
      status: 'active',
      source: 'desktop',
      currentDatabase: false,
      workingDir: meta.path,
      worktreePath: null,
    };
    state.refs.push(passiveA, passiveB, otherDbRef);
    try {
      expect(await restoreRecordedWorktreeOutcome(meta.sessionId, meta.path)).toBe('in-use');
      state.refs.pop();

      const otherOwner = {
        id: 'other-owner',
        status: 'active',
        source: 'desktop',
        currentDatabase: true,
        workingDir: meta.path,
        worktreePath: meta.path,
      };
      state.refs.push(otherOwner);
      expect(await restoreRecordedWorktreeOutcome(meta.sessionId, meta.path)).toBe('in-use');
      state.refs.pop();

      expect(await restoreRecordedWorktreeOutcome(meta.sessionId, meta.path)).toBe(true);
      expect(await fs.readFile(path.join(meta.path, 'draft.txt'), 'utf8')).toBe('shared-passive-deadlock contents\n');
    } finally {
      state.refs = state.refs.filter(
        (row) => !['follow-pr-2377', 'follow-pr-2380', 'other-profile-task', 'other-owner'].includes(
          (row as { id: string }).id,
        ),
      );
    }
  }, 30_000);

  it('safely adopts a manually recreated git worktree for a cleanly recycled record, but refuses plain dirs or dirty-snapshot mismatches', async () => {
    const clean = await createFixture('manual-recreate-clean');
    await fs.rm(path.join(clean.path, 'draft.txt'));
    await fs.writeFile(path.join(clean.path, 'tracked.txt'), 'clean committed state\n');
    await git(clean.path, 'commit', '-am', 'clean commit');
    expect(await recycleManagedWorktree(clean, { canRemove: async () => true })).toBe(true);
    await expect(fs.stat(clean.path)).rejects.toMatchObject({ code: 'ENOENT' });

    await fs.mkdir(clean.path);
    expect(await restoreRecordedWorktreeOutcome(clean.sessionId, clean.path)).toBe(false);
    await fs.rm(clean.path, { recursive: true, force: true });

    await git(repo, 'worktree', 'add', clean.path, clean.branch);
    await fs.writeFile(path.join(clean.path, 'tracked.txt'), 'user manual follow-up\n');
    expect(await restoreRecordedWorktreeOutcome(clean.sessionId, clean.path)).toBe(true);
    expect(await fs.readFile(path.join(clean.path, 'tracked.txt'), 'utf8')).toBe('user manual follow-up\n');
    expect((await readRecycleRecord(clean.path, clean.sessionId))?.phase).toBe('restored');
    expect(state.registry.get(clean.sessionId)?.path).toBe(clean.path);

    const dirty = await createFixture('manual-recreate-dirty');
    expect(await recycleManagedWorktree(dirty, { canRemove: async () => true })).toBe(true);
    const dirtyRecord = (await readRecycleRecord(dirty.path, dirty.sessionId))!;
    await git(repo, 'worktree', 'add', dirty.path, dirty.branch);
    expect(await restoreRecordedWorktreeOutcome(dirty.sessionId, dirty.path)).toBe(false);
    expect((await readRecycleRecord(dirty.path, dirty.sessionId))?.phase).toBe('removed');
    expect(await git(repo, 'rev-parse', dirtyRecord.snapshot!.ref)).toBe(dirtyRecord.snapshot!.commit);

    const detached = await createFixture('manual-recreate-detached');
    await fs.rm(path.join(detached.path, 'draft.txt'));
    await git(detached.path, 'checkout', '--detach');
    await fs.writeFile(path.join(detached.path, 'tracked.txt'), 'unique detached commit\n');
    await git(detached.path, 'commit', '-am', 'unique detached commit');
    const detachedHead = await git(detached.path, 'rev-parse', 'HEAD');
    expect(await recycleManagedWorktree(detached, { canRemove: async () => true })).toBe(true);
    const detachedRecord = (await readRecycleRecord(detached.path, detached.sessionId))!;
    await git(repo, 'worktree', 'add', '--detach', detached.path, 'main');
    expect(await restoreRecordedWorktreeOutcome(detached.sessionId, detached.path)).toBe(false);
    expect((await readRecycleRecord(detached.path, detached.sessionId))?.phase).toBe('removed');
    expect(await git(repo, 'rev-parse', detachedRecord.snapshot!.ref)).toBe(detachedHead);

    const aliased = await createFixture('manual-recreate-aliased');
    await fs.rm(path.join(aliased.path, 'draft.txt'));
    await fs.writeFile(path.join(aliased.path, 'tracked.txt'), 'aliased clean state\n');
    await git(aliased.path, 'commit', '-am', 'aliased clean commit');
    expect(await recycleManagedWorktree(aliased, { canRemove: async () => true })).toBe(true);
    const otherLive = await createFixture('manual-recreate-other-live');
    await fs.mkdir(aliased.path, { recursive: true });
    await fs.copyFile(path.join(otherLive.path, '.git'), path.join(aliased.path, '.git'));
    await fs.copyFile(path.join(otherLive.path, 'tracked.txt'), path.join(aliased.path, 'tracked.txt'));
    expect(await restoreRecordedWorktreeOutcome(aliased.sessionId, aliased.path)).toBe(false);
    expect((await readRecycleRecord(aliased.path, aliased.sessionId))?.phase).toBe('removed');
    expect(state.registry.has(aliased.sessionId)).toBe(false);

    const interrupted = await createFixture('manual-recreate-interrupted');
    await fs.rm(path.join(interrupted.path, 'draft.txt'));
    await fs.writeFile(path.join(interrupted.path, 'tracked.txt'), 'interrupted clean state\n');
    await git(interrupted.path, 'commit', '-am', 'interrupted clean commit');
    expect(await recycleManagedWorktree(interrupted, { canRemove: async () => true })).toBe(true);
    const interruptedSnapshot = (await readRecycleRecord(interrupted.path, interrupted.sessionId))!.snapshot!;
    await git(repo, 'worktree', 'add', interrupted.path, interrupted.branch);
    await fs.writeFile(path.join(interrupted.path, 'tracked.txt'), 'manual edit during interrupted adoption\n');
    const interruptedResult = await restoreRecordedWorktreeWith(interrupted.sessionId, interrupted.path, {
      ...recoveryArchive,
      withRuntimeGuard: task => task(() => !state.registry.has(interrupted.sessionId)),
    });
    expect(interruptedResult).toBe(false);
    const midRecord = await readRecycleRecord(interrupted.path, interrupted.sessionId);
    expect(midRecord?.phase).toBe('removed');
    expect(midRecord?.restoredGeneration).toBe(state.registry.get(interrupted.sessionId)?.generation);
    expect(await git(repo, 'rev-parse', interruptedSnapshot.ref)).toBe(interruptedSnapshot.commit);
    expect(await restoreRecordedWorktreeOutcome(interrupted.sessionId, interrupted.path)).toBe(true);
    expect((await readRecycleRecord(interrupted.path, interrupted.sessionId))?.phase).toBe('restored');
    expect(await fs.readFile(path.join(interrupted.path, 'tracked.txt'), 'utf8')).toBe('manual edit during interrupted adoption\n');
    expect(await git(repo, 'for-each-ref', interruptedSnapshot.ref)).toBe('');
  }, 30_000);
});
