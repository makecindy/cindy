import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commitActiveAppSession } from '../../appSessionState.js';
import {
  accountDirectory, accountOwnerPrefix, readPool, updatePool, writeAccountBindings,
} from '../../subscription-accounts/store.js';
import { configureUserDataDir, getUserDataDir } from '../../userDataPath.js';
import {
  readOutputTailForSession, readWorkflowProgressForTask, type BackgroundTaskReadSources,
} from '../backgroundTaskReadsCore.js';
import { createBackgroundCommandAccess } from '../sessionBackgroundTasksSnapshot.js';
import { registerStopAgentTaskHandler } from '../stopAgentTaskHandler.js';
import { registerStopSessionBackgroundTasksHandler } from '../stopSessionBackgroundTasksHandler.js';
import { MAKER_INVOKE } from '../channels.js';
import { IpcHarness } from './helpers/ipcHarness.js';

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = () => process.env.HOME || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function sources(overrides: Partial<BackgroundTaskReadSources> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-task-reads-'));
  roots.push(root);
  const work = path.join(root, 'work');
  const output = path.join(root, 'bash-1.output');
  fs.writeFileSync(output, 'tail\n');
  const writeWorkflow = (sdkSessionId: string, runId: string) => {
    const dir = path.join(root, '.claude', 'projects', work.replace(/[^a-zA-Z0-9]/g, '-'), sdkSessionId, 'workflows');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'wf_1.json'), JSON.stringify({ taskId: 'wf', runId, status: 'running' }));
  };
  writeWorkflow('sdk-live', 'live-run');
  writeWorkflow('sdk-row', 'row-run');
  const rowReads: string[] = [];
  const src: BackgroundTaskReadSources = {
    findActiveSession: id => ({
      live: { workDir: work, sdkSessionId: 'sdk-live' },
      remote: { workDir: work, sdkSessionId: 'sdk-live', remoteHostId: 'ssh' },
      bare: { workDir: null },
    } as Record<string, ReturnType<BackgroundTaskReadSources['findActiveSession']>>)[id],
    getLiveSession: () => ({ listBackgroundTasks: () => [{ taskId: 'bash-1', outputFile: output }] }),
    readSessionRow: async id => {
      rowReads.push(id);
      if (id === 'row-remote') return { workingDir: work, sdkSessionId: 'sdk-row', remoteHostId: 'ssh' };
      return id === 'row' ? { workingDir: work, sdkSessionId: 'sdk-row', remoteHostId: null } : undefined;
    },
    homeDir: () => root,
    ...overrides,
  };
  return { src, rowReads };
}

describe('background task read core shared by Desktop and Host', () => {
  it('keeps held commands visible and controllable between runtimes without exposing another session’s output', async () => {
    const { src } = sources();
    const output = src.getLiveSession('live')!.listBackgroundTasks()[0].outputFile;
    const held = {
      listActiveBackgroundTasks: () => [{ taskId: 'bash-1', outputFile: output }],
      findBackgroundTaskOutputFile: (id: string) => id === 'bash-1' ? output : undefined,
      stopBackgroundTask: vi.fn(() => true),
    };
    const discardHeldCommands = vi.fn(async () => {});
    const closeSession = vi.fn(async () => {});
    const commands = createBackgroundCommandAccess({
      getLiveSession: () => undefined,
      getHeldCommands: id => id === 'row' || id === 'remote' ? held : undefined,
      discardHeldCommands, closeSession,
    });
    expect(commands.snapshot('row')).toMatchObject({ tasks: [{ taskId: 'bash-1' }], pendingContinuations: 0 });
    expect(commands.snapshot('other').tasks).toEqual([]);
    await expect(readOutputTailForSession(src, 'row', 'bash-1', commands.getLiveSession))
      .resolves.toMatchObject({ ok: true, text: 'tail\n' });
    for (const id of ['other', 'remote']) {
      await expect(readOutputTailForSession(src, id, 'bash-1', commands.getLiveSession))
        .resolves.toEqual({ ok: false, reason: 'unavailable' });
    }
    const ipc = new IpcHarness();
    registerStopAgentTaskHandler(ipc, commands);
    registerStopSessionBackgroundTasksHandler(ipc, {
      closeSession: commands.closeSession, noteSessionReset: vi.fn(), notifyGoalStop: vi.fn(), clearBackgroundActivity: vi.fn(),
    });
    await ipc.invoke(MAKER_INVOKE.STOP_AGENT_TASK, 'row', 'bash-1');
    expect(held.stopBackgroundTask).toHaveBeenCalledExactlyOnceWith('bash-1');
    await ipc.invoke(MAKER_INVOKE.STOP_SESSION_BACKGROUND_TASKS, 'row');
    expect(discardHeldCommands).toHaveBeenCalledExactlyOnceWith('row');
    expect(closeSession).toHaveBeenCalledExactlyOnceWith('row');
  });

  it('combines live and held tasks and stops the current owner if the command moves during lookup', async () => {
    const live = {
      listBackgroundTasks: () => [{ taskId: 'held' }, { taskId: 'live' }],
      countPendingWakeContinuations: () => 2,
      findBackgroundTaskOutputFile: () => undefined,
      stopBackgroundTask: vi.fn(async () => {}),
    };
    const held = {
      listActiveBackgroundTasks: () => [{ taskId: 'held' }],
      findBackgroundTaskOutputFile: () => undefined,
      stopBackgroundTask: vi.fn(() => true),
    };
    let moved = false;
    const commands = createBackgroundCommandAccess({
      getLiveSession: () => live, getHeldCommands: () => moved ? undefined : held,
      discardHeldCommands: vi.fn(), closeSession: vi.fn(),
    });
    expect(commands.snapshot('row')).toEqual({
      tasks: [{ taskId: 'held' }, { taskId: 'live' }], pendingContinuations: 2,
    });
    const ipc = new IpcHarness();
    let owner = 1;
    registerStopAgentTaskHandler(ipc, {
      getLiveSession: id => {
        const startOwner = owner;
        return commands.captureStopTarget(id, () => startOwner === owner);
      },
      stopDetachedTask: async () => { moved = true; return false; },
    });
    await ipc.invoke(MAKER_INVOKE.STOP_AGENT_TASK, 'row', 'held');
    expect(live.stopBackgroundTask).toHaveBeenCalledExactlyOnceWith('held');
    expect(held.stopBackgroundTask).not.toHaveBeenCalled();
    const stale = ipc.invoke(MAKER_INVOKE.STOP_AGENT_TASK, 'row', 'held');
    owner++;
    await stale;
    expect(live.stopBackgroundTask).toHaveBeenCalledTimes(1);
  });

  it('tails only local live sessions and maps failures to the renderer reasons', async () => {
    const { src } = sources();
    await expect(readOutputTailForSession(src, 'live', 'bash-1')).resolves.toMatchObject({ ok: true, text: 'tail\n', size: 5 });
    await expect(readOutputTailForSession(src, 'remote', 'bash-1')).resolves.toEqual({ ok: false, reason: 'unavailable' });
    await expect(readOutputTailForSession(src, '', 'bash-1')).resolves.toEqual({ ok: false, reason: 'forbidden' });
    await expect(readOutputTailForSession(src, 7, 'bash-1')).resolves.toEqual({ ok: false, reason: 'forbidden' });
    await expect(readOutputTailForSession(src, 'live', '')).resolves.toEqual({ ok: false, reason: 'forbidden' });
    const broken = sources({ findActiveSession: () => { throw new Error('maker gone'); } }).src;
    await expect(readOutputTailForSession(broken, 'live', 'bash-1')).resolves.toEqual({ ok: false, reason: 'read_failed' });
  });

  it('reads workflow progress from live sessions, then the stored row, and answers null otherwise', async () => {
    const { src, rowReads } = sources();
    await expect(readWorkflowProgressForTask(src, 'live', 'wf')).resolves.toMatchObject({ runId: 'live-run' });
    await expect(readWorkflowProgressForTask(src, 'remote', 'wf')).resolves.toBeNull();
    await expect(readWorkflowProgressForTask(src, 'bare', 'wf')).resolves.toBeNull();
    expect(rowReads).toEqual([]);
    await expect(readWorkflowProgressForTask(src, 'row', 'wf')).resolves.toMatchObject({ runId: 'row-run' });
    await expect(readWorkflowProgressForTask(src, 'missing', 'wf')).resolves.toBeNull();
    expect(rowReads).toEqual(['row', 'missing']);
    await expect(readWorkflowProgressForTask(src, 'row', '')).resolves.toBeNull();
    await expect(readWorkflowProgressForTask(src, 3, 'wf')).resolves.toBeNull();
    await expect(readWorkflowProgressForTask(src, 'row-remote', 'wf')).resolves.toBeNull();
    const noDb = sources({ readSessionRow: () => { throw new Error('DbClient not ready'); } }).src;
    await expect(readWorkflowProgressForTask(noDb, 'row', 'wf')).resolves.toBeNull();
  });
});

describe('workflow progress stored under the bound Claude account', () => {
  const originalUserData = getUserDataDir();
  const accountId = (suffix: string) => `cindy-${accountOwnerPrefix()}-12345678-1234-4123-8123-${suffix.repeat(12)}`;
  let root = '';
  let work = '';

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-task-accounts-'));
    roots.push(root);
    work = path.join(root, 'work');
    vi.stubEnv('HOME', root);
    vi.stubEnv('USERPROFILE', root);
    configureUserDataDir(path.join(root, 'user-data'));
    commitActiveAppSession('local', null, true);
  });
  afterEach(() => {
    try {
      commitActiveAppSession('local', null, true);
    } finally {
      vi.unstubAllEnvs();
      configureUserDataDir(originalUserData);
    }
  });

  const writeRecord = (configDir: string, sdkSessionId: string, runId: string) => {
    const dir = path.join(configDir, 'projects', work.replace(/[^a-zA-Z0-9]/g, '-'), sdkSessionId, 'workflows');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'wf_1.json'), JSON.stringify({ taskId: 'wf', runId, status: 'failed' }));
    return () => fs.rmSync(dir, { recursive: true });
  };
  const read = (kind: 'active' | 'stored', sdkSessionId: string | null) => readWorkflowProgressForTask({
    findActiveSession: () => kind === 'active' ? { workDir: work, sdkSessionId } : undefined,
    getLiveSession: () => undefined,
    readSessionRow: async () => ({ workingDir: work, sdkSessionId, remoteHostId: null }),
    homeDir: () => root,
  }, 'session', 'wf');

  it.each(['active', 'stored'] as const)('finds the previous workflow through the task binding after /clear for %s sessions', async kind => {
    await writeAccountBindings(['task:session'], 'anthropic', accountId('a'));
    writeRecord(accountDirectory('anthropic', accountId('a')), 'sdk-before-clear', 'before-clear');
    await expect(read(kind, null)).resolves.toMatchObject({ runId: 'before-clear', status: 'failed' });
  });

  it('keeps reading the history directory of a removed account', async () => {
    const id = accountId('a');
    const directory = path.join(root, 'linked-login');
    await updatePool('anthropic', pool => ({
      ...pool,
      accounts: [...pool.accounts, {
        id, paused: false, limit: 4, weight: 1, linkedLogin: { directory, identity: 'user@example.test' },
      }],
    }));
    await writeAccountBindings(['native:sdk'], 'anthropic', id);
    writeRecord(directory, 'sdk', 'removed-account');
    await updatePool('anthropic', pool => ({ ...pool, accounts: pool.accounts.filter(account => account.id !== id) }));
    expect(readPool('anthropic')?.accounts.some(account => account.id === id)).toBe(false);
    expect(accountDirectory('anthropic', id)).not.toBe(directory);
    await expect(read('stored', 'sdk')).resolves.toMatchObject({ runId: 'removed-account', status: 'failed' });
  });

  it.each(['active', 'stored'] as const)('prefers native, then task, then default records for %s sessions', async kind => {
    await writeAccountBindings(['native:sdk'], 'anthropic', accountId('a'));
    await writeAccountBindings(['task:session'], 'anthropic', accountId('b'));
    const removeNative = writeRecord(accountDirectory('anthropic', accountId('a')), 'sdk', 'native');
    const removeTask = writeRecord(accountDirectory('anthropic', accountId('b')), 'sdk', 'task');
    const removeDefault = writeRecord(path.join(root, '.claude'), 'sdk', 'default');
    await expect(read(kind, 'sdk')).resolves.toMatchObject({ runId: 'native' });
    removeNative();
    await expect(read(kind, 'sdk')).resolves.toMatchObject({ runId: 'task' });
    removeTask();
    await expect(read(kind, 'sdk')).resolves.toMatchObject({ runId: 'default' });
    removeDefault();
    await expect(read(kind, 'sdk')).resolves.toBeNull();
  });

  it('never reads an account owned by another user and still honours the task binding', async () => {
    commitActiveAppSession('cloud', 'user-a', true);
    const foreign = accountId('a');
    writeRecord(accountDirectory('anthropic', foreign), 'sdk', 'foreign');
    await writeAccountBindings(['native:sdk', 'task:session'], 'anthropic', foreign);
    await expect(read('stored', 'sdk')).resolves.toMatchObject({ runId: 'foreign' });

    commitActiveAppSession('cloud', 'user-b', true);
    await expect(read('stored', 'sdk')).resolves.toBeNull();
    await writeAccountBindings(['native:sdk'], 'anthropic', foreign);
    await expect(read('stored', 'sdk')).resolves.toBeNull();
    const own = accountId('b');
    await writeAccountBindings(['task:session'], 'anthropic', own);
    writeRecord(accountDirectory('anthropic', own), 'sdk', 'own');
    await expect(read('stored', 'sdk')).resolves.toMatchObject({ runId: 'own' });
  });

  it('does not search accounts that are not bound to the task', async () => {
    await writeAccountBindings(['native:other', 'task:other'], 'anthropic', accountId('a'));
    writeRecord(accountDirectory('anthropic', accountId('a')), 'other', 'unrelated');
    await expect(read('stored', 'sdk')).resolves.toBeNull();
  });
});
