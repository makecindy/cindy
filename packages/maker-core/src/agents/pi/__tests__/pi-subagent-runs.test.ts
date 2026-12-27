import { appendFile, chmod, mkdtemp, mkdir, readFile, readdir, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  canHostControlPiSubagentRun,
  controlPiSubagentRuns,
  hasActivePiSubagentRuns,
  hasActivePiSubagentRunsSync,
  killVerifiedPiSubagentRunner,
  verifyPiSubagentRunnerIdentity,
  listPiSubagentRunDiagnostics,
  listPiSubagentRuns,
  scanPiSubagentRuns,
  acquirePiSubagentLaunchFence,
  clearStalePiSubagentLaunchFence,
  piSubagentLaunchFenceArtifact,
  isPiSubagentLaunchFenceActive,
  piSubagentDeletedTombstonePath,
  writePiSubagentDeletedTombstone,
  clearPiSubagentDeletedTombstone,
  isPiSubagentRunStale,
  piSubagentControlOwnership,
  piSubagentApprovalScope,
  piSubagentLaunchFencePath,
  piSubagentOwnerHostPid,
  piSubagentOwnerIdentity,
  piSubagentRunRoot,
  piSubagentRuntimeOwnerId,
  requestStopAllPiSubagentRunsSync,
  readPiSubagentTranscriptPage,
  PiSubagentRunnerExitUnconfirmedError,
  recordPiSubagentRunnerFailure,
  resumePiSubagentRun,
  stopAllPiSubagentRunsForExit,
  stopAndRemovePiSubagentRuns,
  stopPiSubagentRunsForAccountBoundary,
  syncPiSubagentPermissions,
  type PiSubagentRunStatus,
} from '../pi-subagent-runs.js';

interface SpawnSyncStub {
  status?: number | null;
  stdout?: string;
  error?: Error;
}
const childProcess = vi.hoisted(() => ({
  spawn: vi.fn(),
  spawnSync: vi.fn((..._args: unknown[]) => ({ status: 0, stdout: '' } as {
    status?: number | null;
    stdout?: string;
    error?: Error;
  })),
  probeDelayMs: 0,
  asyncProbe: undefined as undefined | ((file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>),
  execFile: Object.assign(
    vi.fn(),
    {
      [Symbol.for('nodejs.util.promisify.custom')]: async (file: string, args: string[]) => {
        if (childProcess.asyncProbe) return childProcess.asyncProbe(file, args);
        if (childProcess.probeDelayMs > 0) {
          await new Promise((resolve) => { setTimeout(resolve, childProcess.probeDelayMs); });
        }
        const result = childProcess.spawnSync(file, args) as {
          status?: number | null;
          stdout?: string;
          error?: Error;
        };
        if (result.error) throw result.error;
        if ((result.status ?? 0) !== 0) throw new Error(`probe exited ${result.status}`);
        return { stdout: result.stdout ?? '', stderr: '' };
      },
    },
  ),
}));
vi.mock('node:child_process', () => childProcess);

const windowsProbe = vi.hoisted(() => ({
  readWindowsProcessStartTimeSec: vi.fn<(_pid: number) => number | null | undefined>(() => undefined),
  readWindowsProcessCommandLine: vi.fn<
    (_pid: number) => { status: 'unreadable' } | { status: 'text'; text: string } | undefined
  >(() => undefined),
  readWindowsRecoveryProcessInventory: vi.fn<(_deadline: number) => string[] | null | undefined>(() => undefined),
}));
vi.mock('../windows-process-probe.js', () => windowsProbe);

const fsKnobs = vi.hoisted(() => ({
  failWriteFileOnce: false,
  holdRmOnce: null as null | Promise<void>,
  onRmHeld: null as null | (() => void),
  rmFailures: null as null | { remaining: number; code: string },
  rmAttempts: 0,
  onOpen: null as null | ((file: string) => Promise<void> | void),
  onLstat: null as null | ((file: string) => Promise<void> | void),
  onRead: null as null | ((file: string) => Promise<void> | void),
  runDirectoryHandle: null as null | { path: string; sync: () => Promise<void> },
  isolateProcfs: false,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const readFile = ((...args: Parameters<typeof actual.readFile>) => {
    if (fsKnobs.isolateProcfs && String(args[0]).startsWith('/proc/')) {
      return Promise.reject(Object.assign(new Error('fixture process is absent'), { code: 'ENOENT' }));
    }
    return actual.readFile(...args);
  }) as typeof actual.readFile;
  const readdir = ((...args: Parameters<typeof actual.readdir>) => {
    if (fsKnobs.isolateProcfs && String(args[0]) === '/proc') return Promise.resolve([]);
    return actual.readdir(...args);
  }) as typeof actual.readdir;
  const writeFile: typeof actual.writeFile = async (...args) => {
    if (fsKnobs.failWriteFileOnce) {
      fsKnobs.failWriteFileOnce = false;
      throw Object.assign(new Error('EPERM: simulated sharing conflict'), { code: 'EPERM' });
    }
    return actual.writeFile(...args);
  };
  const open: typeof actual.open = async (...args) => {
    await fsKnobs.onOpen?.(String(args[0]));
    const directory = fsKnobs.runDirectoryHandle;
    if (directory && args[0] === directory.path && args[1] === 'r') {
      return { sync: directory.sync, close: async () => {} } as Awaited<ReturnType<typeof actual.open>>;
    }
    const handle = await actual.open(...args);
    if (!fsKnobs.onRead) return handle;
    const origRead = handle.read.bind(handle);
    handle.read = (async (...readArgs: Parameters<typeof handle.read>) => {
      await fsKnobs.onRead?.(String(args[0]));
      return origRead(...readArgs);
    }) as typeof handle.read;
    return handle;
  };
  const rm: typeof actual.rm = async (...args) => {
    const gate = fsKnobs.holdRmOnce;
    if (gate) {
      fsKnobs.holdRmOnce = null;
      fsKnobs.onRmHeld?.();
      await gate;
    }
    fsKnobs.rmAttempts += 1;
    const failures = fsKnobs.rmFailures;
    if (failures && failures.remaining > 0) {
      failures.remaining -= 1;
      throw Object.assign(new Error(`${failures.code}: simulated file lock`), {
        code: failures.code,
      });
    }
    return actual.rm(...args);
  };
  const lstat = ((...args: Parameters<typeof actual.lstat>) => {
    return Promise.resolve(fsKnobs.onLstat?.(String(args[0]))).then(() => actual.lstat(...args));
  }) as typeof actual.lstat;
  return { ...actual, default: { ...actual, readFile, readdir, writeFile, open, lstat, rm }, readFile, readdir, writeFile, open, lstat, rm };
});

const roots: string[] = [];
const noopRunnerLaunch = async (): Promise<void> => undefined;

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cindy-pi-subagent-runs-'));
  roots.push(root);
  return root;
}

function status(runId: string, overrides: Partial<PiSubagentRunStatus> = {}): PiSubagentRunStatus {
  return {
    version: 1,
    runId,
    taskId: 'tool-1',
    parentSessionId: 'session-1',
    runtimeOwnerId: 'owner-a',
    runnerInstanceId: 'runner-1',
    runnerPid: process.pid,
    state: 'running',
    startedAt: 10,
    updatedAt: 20,
    tasks: [{
      childId: `${runId}-1`,
      sessionId: `${runId}-1`,
      agent: 'scout',
      status: 'running',
    }],
    ...overrides,
  };
}

async function writeStatus(root: string, value: PiSubagentRunStatus): Promise<void> {
  const dir = path.join(root, value.runId);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'status.json'), `${JSON.stringify(value)}\n`);
}

async function readControls(root: string, runId: string): Promise<Array<Record<string, unknown>>> {
  const dir = path.join(root, runId, 'controls');
  const files = (await readdir(dir)).filter((file) => file.endsWith('.json'));
  return Promise.all(files.map(async (file) => JSON.parse(
    await readFile(path.join(dir, file), 'utf8'),
  ) as Record<string, unknown>));
}

afterEach(async () => {
  childProcess.asyncProbe = undefined;
  windowsProbe.readWindowsProcessStartTimeSec.mockReset();
  windowsProbe.readWindowsProcessStartTimeSec.mockReturnValue(undefined);
  windowsProbe.readWindowsProcessCommandLine.mockReset();
  windowsProbe.readWindowsProcessCommandLine.mockReturnValue(undefined);
  windowsProbe.readWindowsRecoveryProcessInventory.mockReset();
  windowsProbe.readWindowsRecoveryProcessInventory.mockReturnValue(undefined);
  fsKnobs.failWriteFileOnce = false;
  fsKnobs.holdRmOnce = null;
  fsKnobs.onRmHeld = null;
  fsKnobs.rmFailures = null;
  fsKnobs.rmAttempts = 0;
  fsKnobs.onOpen = null;
  fsKnobs.onLstat = null;
  fsKnobs.onRead = null;
  fsKnobs.runDirectoryHandle = null;
  fsKnobs.isolateProcfs = false;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('PI durable subagent run store', () => {
  it('selects only the newest generation of a logical task before delivering historical payloads', async () => {
    const root = await makeRoot();
    const older = status('123e4567-e89b-42d3-a456-4266141740ab', {
      taskId: 'same-task', state: 'completed', startedAt: 10,
    });
    const newer = status('123e4567-e89b-42d3-a456-4266141740ac', {
      taskId: 'same-task', state: 'completed', startedAt: 20,
    });
    await writeStatus(root, older);
    await writeStatus(root, newer);
    const discovered = [];
    const observed: string[] = [];
    for await (const run of scanPiSubagentRuns(root, { latestPerTask: true, onRead: run => { observed.push(run.runId); } })) discovered.push(run);
    expect(discovered.map((run) => run.runId)).toEqual([newer.runId]);
    expect(observed.sort()).toEqual([older.runId, newer.runId].sort());
  });

  it('streams historical status files lazily and closes the directory after early cancellation', async () => {
    const root = await makeRoot();
    const ids = ['123e4567-e89b-42d3-a456-4266141740ab', '123e4567-e89b-42d3-a456-4266141740ac'];
    for (const id of ids) await writeStatus(root, status(id, { state: 'completed' }));
    const iterator = scanPiSubagentRuns(root);
    const first = await iterator.next();
    expect(first.done).toBe(false);
    const other = ids.find((id) => id !== first.value!.runId)!;
    await writeFile(path.join(root, other, 'status.json'), 'corrupt');
    expect((await iterator.next()).done).toBe(true);
    const early = scanPiSubagentRuns(root);
    await early.next();
    await early.return(undefined);
    await rm(root, { recursive: true, force: true });
  });

  it('records a host-observed runner failure without rewriting completed child results', async () => {
    const root = await makeRoot();
    const runId = '123e4567-e89b-42d3-a456-4266141740ab';
    const runDir = path.join(root, runId);
    const completedChild = `${runId}-1`;
    const runningChild = `${runId}-2`;
    await mkdir(runDir, { recursive: true });
    await writeFile(path.join(runDir, 'config.json'), `${JSON.stringify({
      version: 1,
      runId,
      taskId: 'tool-host-failure',
      parentSessionId: 'session-1',
      runtimeOwnerId: 'owner-a',
      runDir,
      cwd: root,
      binary: '/pi',
      tasks: [
        { childId: completedChild, sessionId: completedChild, agent: 'scout', task: 'a', tools: 'read', profilePrompt: 'a', provider: 'cindy' },
        { childId: runningChild, sessionId: runningChild, agent: 'scout', task: 'b', tools: 'read', profilePrompt: 'b', provider: 'cindy' },
      ],
    })}\n`);
    await writeFile(path.join(runDir, 'status.json'), `${JSON.stringify({
      ...status(runId),
      taskId: 'tool-host-failure',
      tasks: [
        { childId: completedChild, sessionId: completedChild, agent: 'scout', status: 'completed', output: 'done', endedAt: 30 },
        { childId: runningChild, sessionId: runningChild, agent: 'scout', status: 'running' },
      ],
    })}\n`);

    await recordPiSubagentRunnerFailure(runDir, 'host process exited');
    const [recorded] = await listPiSubagentRuns(root);
    expect(recorded?.state).toBe('failed');
    expect(recorded?.tasks[0]).toMatchObject({ status: 'completed', output: 'done', endedAt: 30 });
    expect(recorded?.tasks[1]).toMatchObject({ status: 'failed', error: 'host process exited' });
  });

  it('derives a contained parent-session root and rejects traversal ids', () => {
    expect(piSubagentRunRoot('/agent-home', 'session-1')).toBe(
      path.join('/agent-home', 'runtime', 'pi-subagent-runs', 'session-1'),
    );
    expect(() => piSubagentRunRoot('/agent-home', '../escape')).toThrow(/unsafe/);
    expect(() => piSubagentRunRoot('/agent-home', 'a\\b')).toThrow(/unsafe/);
  });

  it('keeps the deleted-task tombstone outside the run root and rejects traversal ids', async () => {
    expect(piSubagentDeletedTombstonePath('/agent-home', 'session-1')).toBe(
      path.join('/agent-home', 'runtime', 'pi-subagent-deleted', 'session-1'),
    );
    expect(piSubagentDeletedTombstonePath('/agent-home', 'session-1')).not.toContain(
      `${path.sep}pi-subagent-runs${path.sep}`,
    );
    expect(() => piSubagentDeletedTombstonePath('/agent-home', '../escape')).toThrow(/unsafe/);
    const agentHome = await mkdtemp(path.join(os.tmpdir(), 'cindy-pi-tombstone-'));
    roots.push(agentHome);
    await writePiSubagentDeletedTombstone(agentHome, 'session-1');
    expect(existsSync(piSubagentDeletedTombstonePath(agentHome, 'session-1'))).toBe(true);
    await clearPiSubagentDeletedTombstone(agentHome, 'session-1');
    expect(existsSync(piSubagentDeletedTombstonePath(agentHome, 'session-1'))).toBe(false);
    await expect(clearPiSubagentDeletedTombstone(agentHome, 'session-1')).resolves.toBeUndefined();
  });

  it('refuses host resume after a deleted-task tombstone is published', async () => {
    const agentHome = await mkdtemp(path.join(os.tmpdir(), 'cindy-pi-resume-tombstone-'));
    roots.push(agentHome);
    const root = piSubagentRunRoot(agentHome, 'session-1');
    const runId = '123e4567-e89b-42d3-a456-4266141740aa';
    await writeStatus(root, status(runId, { state: 'completed' }));
    await writePiSubagentDeletedTombstone(agentHome, 'session-1');
    await expect(resumePiSubagentRun(root, 'tool-1', 'continue', {
      launchRunner: noopRunnerLaunch,
      env: {},
      runtimeOwnerId: 'owner-a',
      permissionSnapshot: { mode: 'ask', readOnlyRoots: [] },
    })).rejects.toThrow(/parent task was deleted/i);
  });

  it.each([2, 3])('removes a queued resume and never spawns after the profile owner changes at check %i', async rejectAt => {
    const agentHome = await makeRoot();
    const root = piSubagentRunRoot(agentHome, 'session-1');
    const runId = '123e4567-e89b-42d3-a456-4266141740ac';
    const sourceDir = path.join(root, runId);
    const configHome = path.join(sourceDir, 'pi-home');
    const sessionDir = path.join(sourceDir, 'sessions');
    await mkdir(configHome, { recursive: true });
    await mkdir(sessionDir);
    await writeStatus(root, status(runId, { state: 'completed',
      tasks: [{ childId: 'child-1', sessionId: 'native-1', agent: 'scout', status: 'completed' }] }));
    await writeFile(path.join(sourceDir, 'config.json'), JSON.stringify({
      version: 1, runId, runDir: sourceDir, taskId: 'tool-1', parentSessionId: 'session-1',
      cwd: root, binary: '/pi', tasks: [{ childId: 'child-1', sessionId: 'native-1',
        sessionDir, agent: 'scout', task: 'old', tools: 'read', profilePrompt: 'scout', provider: 'cindy' }],
    }));
    await writeFile(path.join(configHome, 'models.json'), '{}');
    await writeFile(path.join(sourceDir, 'cindy-bridge.ts'), 'export {}');
    await writeFile(path.join(sourceDir, 'runner.cjs'), '');
    const spawn = vi.fn(noopRunnerLaunch);
    let checks = 0;
    await expect(resumePiSubagentRun(root, 'tool-1', 'continue', {
      launchRunner: spawn, env: {}, runtimeOwnerId: 'owner-a',
      permissionSnapshot: { mode: 'ask', readOnlyRoots: [] },
      assertWriteAuthority: () => { if (++checks === rejectAt) throw new Error('profile held'); },
    })).rejects.toThrow('profile held');
    expect(checks).toBeGreaterThanOrEqual(rejectAt);
    expect(spawn).not.toHaveBeenCalled();
    expect(await readdir(root)).toEqual([runId]);
  });

  it('checks the deleted-task tombstone after publishing queued on host resume', () => {
    const source = readFileSync(new URL('../pi-subagent-runs.ts', import.meta.url), 'utf8')
      .replace(/\r\n/g, '\n');
    const claimed = source.indexOf('async function resumeClaimedPiSubagentRun(');
    const publish = source.indexOf("state: 'queued'", claimed);
    const spawned = source.indexOf('await launch.launchRunner', claimed);
    const firstTombstone = source.indexOf(
      'isPiSubagentDeletedTombstonePresent(agentHome, path.basename(root))',
      claimed,
    );
    const lastTombstone = source.lastIndexOf(
      'isPiSubagentDeletedTombstonePresent(agentHome, path.basename(root))',
      spawned,
    );
    const lastStaging = source.lastIndexOf(
      "await writeAtomicJson(path.join(runDir, 'config.json')",
      spawned,
    );
    expect(publish).toBeGreaterThan(claimed);
    expect(firstTombstone).toBeGreaterThan(publish);
    expect(source.indexOf('recordPiSubagentRunnerFailure(runDir', spawned))
      .toBeGreaterThan(spawned);
    expect(source.indexOf('instanceof PiSubagentRunnerExitUnconfirmedError', spawned))
      .toBeGreaterThan(spawned);
    expect(source.indexOf('instanceof PiSubagentRunnerExitUnconfirmedError', spawned))
      .toBeLessThan(source.indexOf('recordPiSubagentRunnerFailure(runDir', spawned));
    expect(lastStaging).toBeGreaterThan(firstTombstone);
    expect(lastTombstone).toBeGreaterThan(lastStaging);
    expect(spawned).toBeGreaterThan(lastTombstone);
  });

  it('keeps unconfirmed runner-exit errors distinguishable from ordinary launch failures', () => {
    const error = new PiSubagentRunnerExitUnconfirmedError('PI Subagent runner did not become ready');
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(PiSubagentRunnerExitUnconfirmedError);
    expect(error.name).toBe('PiSubagentRunnerExitUnconfirmedError');
  });

  it('reports UUID-contained corrupt runs without trusting disk PIDs', async () => {
    const root = await makeRoot();
    const runId = '123e4567-e89b-42d3-a456-426614174099';
    const dir = path.join(root, runId);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'status.json'), '{not-json');
    await writeFile(path.join(dir, 'config.json'), JSON.stringify({
      taskId: 'opaque-task', parentSessionId: 'session-1', title: 'Recover this task',
      runnerPid: 12345,
    }));

    await expect(listPiSubagentRunDiagnostics(root)).resolves.toEqual([
      expect.objectContaining({
        runId,
        taskId: 'opaque-task',
        parentSessionId: 'session-1',
        title: 'Recover this task',
        message: expect.stringContaining('not resumed or signaled'),
      }),
    ]);
  });

  it('lists only validated UUID-contained status records', async () => {
    const root = await makeRoot();
    const runId = '123e4567-e89b-42d3-a456-426614174000';
    await writeStatus(root, status(runId));
    await mkdir(path.join(root, '..-escape'), { recursive: true });
    await writeFile(path.join(root, '..-escape', 'status.json'), '{}');

    await expect(listPiSubagentRuns(root)).resolves.toEqual([
      expect.objectContaining({ runId, taskId: 'tool-1', state: 'running' }),
    ]);
  });

  it('projects a dead runner with an expired heartbeat as a stale diagnostic', async () => {
    const root = await makeRoot();
    const runId = '123e4567-e89b-42d3-a456-426614174011';
    await writeStatus(root, status(runId, {
      runnerPid: 2_147_483_647,
      startedAt: Date.now() - 60_000,
      updatedAt: Date.now() - 30_000,
    }));

    await expect(listPiSubagentRuns(root)).resolves.toEqual([]);
    await expect(listPiSubagentRunDiagnostics(root)).resolves.toEqual([
      expect.objectContaining({
        kind: 'stale',
        runId,
        taskId: 'tool-1',
        message: expect.stringContaining('stopped unexpectedly'),
      }),
    ]);
    await expect(stopAndRemovePiSubagentRuns(root, 100)).resolves.toBe(true);
  });

  it('treats an abandoned launch-pending status without a runner pid as stale', async () => {
    const root = await makeRoot();
    const runId = '123e4567-e89b-42d3-a456-426614174013';
    await writeStatus(root, status(runId, {
      runnerInstanceId: `launch-pending-${runId}`,
      runnerPid: undefined,
      state: 'queued',
      startedAt: Date.now() - 60_000,
      updatedAt: Date.now() - 30_000,
    }));

    await expect(listPiSubagentRuns(root)).resolves.toEqual([]);
    await expect(listPiSubagentRunDiagnostics(root)).resolves.toEqual([
      expect.objectContaining({ kind: 'stale', runId }),
    ]);
  });

  it('does not treat a live-owner launch-pending record as stale before a runner pid exists', async () => {
    const root = await makeRoot();
    const runId = '123e4567-e89b-42d3-a456-426614174014';
    await writeStatus(root, status(runId, {
      runnerInstanceId: `launch-pending-${runId}`,
      runnerPid: undefined,
      runtimeOwnerId: piSubagentRuntimeOwnerId(process.pid, 'session-1'),
      state: 'queued',
      startedAt: Date.now() - 60_000,
      updatedAt: Date.now() - 30_000,
    }));
    await expect(listPiSubagentRuns(root)).resolves.toEqual([
      expect.objectContaining({ runId, state: 'queued' }),
    ]);
  });

  it('detects and synchronously requests stop for active runners on force exit', async () => {
    const agentHome = await makeRoot();
    const root = piSubagentRunRoot(agentHome, 'session-1');
    const runId = '123e4567-e89b-42d3-a456-426614174005';
    await writeStatus(root, status(runId));

    expect(hasActivePiSubagentRunsSync(agentHome)).toBe(true);
    expect(requestStopAllPiSubagentRunsSync(agentHome)).toBe(1);
    const control = JSON.parse(await readFile(path.join(root, runId, 'control.json'), 'utf8')) as {
      action: string;
    };
    expect(control.action).toBe('stop');
  });

  it('polls completed history without inspecting its owner process', async () => {
    const agentHome = await makeRoot();
    const root = piSubagentRunRoot(agentHome, 'session-1');
    const runId = '123e4567-e89b-42d3-a456-426614174005';
    const scope = { hostPid: process.pid };
    await writeStatus(root, status(runId, {
      state: 'completed',
      runtimeOwnerId: `${process.ppid}.100:other-window`,
    }));

    childProcess.spawnSync.mockClear();
    expect(hasActivePiSubagentRunsSync(agentHome, scope)).toBe(false);
    expect(childProcess.spawnSync).not.toHaveBeenCalled();
    await expect(hasActivePiSubagentRuns(agentHome, scope)).resolves.toBe(false);
    expect(childProcess.spawnSync).not.toHaveBeenCalled();

    await rm(path.join(root, runId, 'status.json'));
    await expect(hasActivePiSubagentRuns(agentHome, scope)).resolves.toBe(true);
  });

  it('only treats a missing runs directory as idle; other scan failures stay active', () => {
    expect(hasActivePiSubagentRunsSync(path.join(os.tmpdir(), 'cindy-pi-no-such-home'))).toBe(false);
    const source = readFileSync(new URL('../pi-subagent-runs.ts', import.meta.url), 'utf8')
      .replace(/\r\n/g, '\n');
    const fn = source.slice(
      source.indexOf('export function hasActivePiSubagentRunsSync('),
      source.indexOf('export function requestStopAllPiSubagentRunsSync('),
    );
    expect(fn).toContain("code === 'ENOENT') return false");
    expect(fn).toContain('return true;');
    expect(fn).not.toMatch(/readdirSync\(parentRoot[\s\S]*?catch \{ return false; \}/);
  });

  describe('stale detection after an expired heartbeat', () => {
    let runnerPid = 910_001;
    const runnerScript = '/runs/cindy-subagent-runner.cjs';
    const restores: Array<() => void> = [];

    beforeEach(() => { runnerPid += 1; });

    function runnerIdentityCacheBust(): void {
      runnerPid += 1;
      stubAliveRunner();
    }

    function stubAliveRunner(): void {
      const real = process.kill.bind(process);
      const spy = vi.spyOn(process, 'kill').mockImplementation(
        ((pid: number, signal?: NodeJS.Signals | number) => (
          signal === 0 && pid === runnerPid ? true : real(pid, signal)
        )) as typeof process.kill,
      );
      restores.push(() => spy.mockRestore());
    }

    function stubCommandLine(matches: boolean): void {
      childProcess.spawnSync.mockImplementation(() => ({
        status: 0,
        stdout: matches ? `node ${runnerScript} config.json` : 'node /some/other/program.js',
      }));
    }

    const expired = (overrides: Partial<PiSubagentRunStatus> = {}): PiSubagentRunStatus =>
      status('123e4567-e89b-42d3-a456-4266141740b0', {
        runnerPid,
        runnerScript,
        startedAt: Date.now() - 600_000,
        updatedAt: Date.now() - 600_000,
        ...overrides,
      });

    afterEach(() => {
      restores.splice(0).forEach((restore) => restore());
      childProcess.spawnSync.mockReset();
      childProcess.spawnSync.mockImplementation((..._args: unknown[]) => ({ status: 0, stdout: '' }));
    });

    it('treats a recycled runner pid as stale and stops blocking the sweep', async () => {
      stubAliveRunner();
      stubCommandLine(false);
      const root = await makeRoot();
      await writeStatus(root, expired());

      await expect(listPiSubagentRuns(root)).resolves.toEqual([]);
      await expect(listPiSubagentRunDiagnostics(root)).resolves.toEqual([
        expect.objectContaining({ kind: 'stale' }),
      ]);
      await expect(stopPiSubagentRunsForAccountBoundary(root, { timeoutMs: 0 }))
        .resolves.toBe(true);
    });

    it('keeps a run active when the pid is still that runner', async () => {
      stubAliveRunner();
      stubCommandLine(true);
      const root = await makeRoot();
      await writeStatus(root, expired());

      await expect(listPiSubagentRuns(root)).resolves.toEqual([
        expect.objectContaining({ state: 'running' }),
      ]);
    });

    it('asks ps for untruncated arguments so utility-process command lines still match', () => {
      stubAliveRunner();
      const seen: string[][] = [];
      childProcess.spawnSync.mockImplementation((file: unknown, args?: unknown) => {
        if (file === 'ps' && Array.isArray(args)) seen.push(args as string[]);
        return { status: 0, stdout: `node ${runnerScript} config.json` };
      });
      expect(verifyPiSubagentRunnerIdentity(expired())).toBe(true);
      if (seen.length > 0) {
        expect(seen[0]).toEqual(expect.arrayContaining(['-ww']));
      }
    });

    it('treats another Subagent utility process at a recycled pid as gone', async () => {
      stubAliveRunner();
      childProcess.spawnSync.mockImplementation(() => ({
        status: 0,
        stdout: '/Applications/Cindy.app/Contents/Frameworks/Cindy Helper.app/Contents/MacOS/Cindy Helper --utility-sub-type=node /app/piSubagentRunnerProcess.js /runs/other-run/runner.cjs',
      }));
      const root = await makeRoot();
      await writeStatus(root, expired());

      await expect(listPiSubagentRuns(root)).resolves.toEqual([]);
      await expect(stopPiSubagentRunsForAccountBoundary(root, { timeoutMs: 0 }))
        .resolves.toBe(true);
    });

    it('still treats another Cindy utility process as a recycled pid', async () => {
      stubAliveRunner();
      childProcess.spawnSync.mockImplementation(() => ({
        status: 0,
        stdout: '/Applications/Cindy.app/Contents/Frameworks/Cindy Helper.app/Contents/MacOS/Cindy Helper --utility-sub-type=node /app/watcherHostProcess.js',
      }));
      const root = await makeRoot();
      await writeStatus(root, expired());

      await expect(listPiSubagentRuns(root)).resolves.toEqual([]);
      await expect(stopPiSubagentRunsForAccountBoundary(root, { timeoutMs: 0 }))
        .resolves.toBe(true);
    });

    it('keeps an unverifiable runner active rather than declaring it stale', async () => {
      stubAliveRunner();
      childProcess.spawnSync.mockImplementation(() => ({
        status: null,
        stdout: '',
        error: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }),
      }));
      const agentHome = await makeRoot();
      const root = piSubagentRunRoot(agentHome, 'session-1');
      await writeStatus(root, expired());

      await expect(listPiSubagentRuns(root)).resolves.toEqual([
        expect.objectContaining({ state: 'running' }),
      ]);
      await expect(stopAllPiSubagentRunsForExit(agentHome, 0, { killUnresponsiveRunners: true }))
        .resolves.toBe(false);
      await expect(stopAndRemovePiSubagentRuns(root, 0)).resolves.toBe(false);
      await expect(readdir(root)).resolves.toContain(
        '123e4567-e89b-42d3-a456-4266141740b0',
      );
    });

    it('answers the same as the reclaim path for the same process', async () => {
      stubAliveRunner();
      for (const [label, matches] of [['running', true], ['gone', false]] as const) {
        stubCommandLine(matches);
        runnerIdentityCacheBust();
        expect(isPiSubagentRunStale(expired())).toBe(label === 'gone');
        expect(await killVerifiedPiSubagentRunner(expired())).toBe(label === 'gone');
      }
    });

    it('keeps legacy records without a runner script on the pid-only answer', async () => {
      stubAliveRunner();
      stubCommandLine(false);
      const root = await makeRoot();
      await writeStatus(root, expired({ runnerScript: undefined }));

      await expect(listPiSubagentRuns(root)).resolves.toEqual([
        expect.objectContaining({ state: 'running' }),
      ]);
    });

    it('drops a cached identity the moment the runner exits', async () => {
      const real = process.kill.bind(process);
      let alive = true;
      const spy = vi.spyOn(process, 'kill').mockImplementation(
        ((pid: number, signal?: NodeJS.Signals | number) => {
          if (pid !== runnerPid) return real(pid, signal);
          if (signal === 0 && !alive) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
          return true;
        }) as typeof process.kill,
      );
      restores.push(() => spy.mockRestore());
      stubCommandLine(true);
      const agentHome = await makeRoot();
      const root = piSubagentRunRoot(agentHome, 'session-1');
      await writeStatus(root, expired());

      await expect(listPiSubagentRuns(root)).resolves.toEqual([
        expect.objectContaining({ state: 'running' }),
      ]);
      expect(childProcess.spawnSync).toHaveBeenCalledTimes(1);

      alive = false;
      await expect(listPiSubagentRuns(root)).resolves.toEqual([]);
      expect(childProcess.spawnSync).toHaveBeenCalledTimes(1);
      await expect(stopAllPiSubagentRunsForExit(agentHome, 0, { killUnresponsiveRunners: true }))
        .resolves.toBe(true);
    });

    it('reuses asynchronous runner identity across scans but checks exit before the cache', async () => {
      const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      restores.push(() => Object.defineProperty(process, 'platform', platform));
      let now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      restores.push(() => clock.mockRestore());
      let alive = true;
      const realKill = process.kill.bind(process);
      const kill = vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
        if (pid !== runnerPid || signal !== 0) return realKill(pid, signal);
        if (!alive) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
        return true;
      }) as typeof process.kill);
      restores.push(() => kill.mockRestore());
      const probe = vi.fn(async () => ({ stdout: `node ${runnerScript} config.json`, stderr: '' }));
      childProcess.asyncProbe = probe;
      const root = await makeRoot();
      const run = expired();
      await writeStatus(root, run);
      const collect = async () => {
        const found = [];
        for await (const item of scanPiSubagentRuns(root, { latestPerTask: true })) found.push(item.runId);
        return found;
      };
      await expect(collect()).resolves.toEqual([run.runId]);
      await expect(collect()).resolves.toEqual([run.runId]);
      await expect(listPiSubagentRunDiagnostics(root)).resolves.toEqual([]);
      expect(probe).toHaveBeenCalledTimes(1);
      now += 10_001;
      await expect(collect()).resolves.toEqual([run.runId]);
      expect(probe).toHaveBeenCalledTimes(2);
      alive = false;
      await expect(collect()).resolves.toEqual([]);
      await expect(listPiSubagentRunDiagnostics(root)).resolves.toEqual([
        expect.objectContaining({ kind: 'stale', runId: run.runId }),
      ]);
      expect(probe).toHaveBeenCalledTimes(2);
    });

    it('reports a reclaim when the recorded pid now runs something else', async () => {
      stubAliveRunner();
      stubCommandLine(false);
      await expect(killVerifiedPiSubagentRunner(expired())).resolves.toBe(true);
    });

    it('never probes while the heartbeat is fresh', async () => {
      stubAliveRunner();
      stubCommandLine(false);
      const root = await makeRoot();
      await writeStatus(root, expired({ updatedAt: Date.now() }));

      await expect(listPiSubagentRuns(root)).resolves.toEqual([
        expect.objectContaining({ state: 'running' }),
      ]);
      expect(childProcess.spawnSync).not.toHaveBeenCalled();
    });
  });

  describe('owner instance identity', () => {
    let nextOwnerPid = 900_001;
    const restores: Array<() => void> = [];

    function stubAliveOwner(pid: number): void {
      const real = process.kill.bind(process);
      const spy = vi.spyOn(process, 'kill').mockImplementation(
        ((target: number, signal?: NodeJS.Signals | number) => (
          signal === 0 && target === pid ? true : real(target, signal)
        )) as typeof process.kill,
      );
      restores.push(() => spy.mockRestore());
    }

    function stubStartProbe(startTimeSec: number | null): void {
      childProcess.spawnSync.mockImplementation((...args: unknown[]) => {
        if (startTimeSec === null) return { status: 1, stdout: '' };
        if (args[0] !== 'ps') return { status: 0, stdout: String(startTimeSec) };
        const elapsed = Math.max(0, Math.round(Date.now() / 1_000) - startTimeSec);
        return {
          status: 0,
          stdout: `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, '0')}`,
        };
      });
    }

    function foreignOwnerId(pid: number, startTimeSec: number): string {
      return `${pid}.${startTimeSec}:scope-foreign`;
    }

    const nowSec = (): number => Math.round(Date.now() / 1_000);
    const run = (runtimeOwnerId: string): PiSubagentRunStatus =>
      status('123e4567-e89b-42d3-a456-426614174090', { runtimeOwnerId });

    afterEach(() => {
      restores.splice(0).forEach((restore) => restore());
      childProcess.spawnSync.mockReset();
      childProcess.spawnSync.mockImplementation((..._args: unknown[]) => ({ status: 0, stdout: '' }));
    });

    it.each(['win32', 'darwin', 'linux'] as const)('checks approval identity without blocking on %s', async (platform) => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
      Object.defineProperty(process, 'platform', { ...original, value: platform });
      restores.push(() => Object.defineProperty(process, 'platform', original));
      const ownerPid = nextOwnerPid++;
      stubAliveOwner(ownerPid);
      const started = nowSec() - 600;
      const foreign = run(foreignOwnerId(ownerPid, started));
      const scope = () => piSubagentApprovalScope(foreign, 'current-handle', process.pid, 'session-1');
      let answer!: (value: { stdout: string; stderr: string }) => void;
      const probe = vi.fn((_file: string, _args: string[]) => new Promise<{ stdout: string; stderr: string }>((resolve) => { answer = resolve; }));
      childProcess.asyncProbe = probe;
      childProcess.spawnSync.mockClear();
      const first = scope();
      const second = scope();
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      expect(childProcess.spawnSync).not.toHaveBeenCalled();
      expect(probe).toHaveBeenCalledTimes(1);
      expect(probe.mock.calls[0]?.[0]).toBe(platform === 'win32' ? 'powershell.exe' : 'ps');
      answer({ stdout: platform === 'win32' ? String(started) : '10:00', stderr: '' });
      await expect(first).resolves.toBe('refused');
      await expect(second).resolves.toBe('refused');

      const recycled = scope();
      expect(probe).toHaveBeenCalledTimes(2);
      answer({ stdout: platform === 'win32' ? String(nowSec() - 5) : '00:05', stderr: '' });
      await expect(recycled).resolves.toBe('adopted');
      childProcess.asyncProbe = async () => { throw new Error('unreadable'); };
      await expect(scope()).resolves.toBe('refused');
      await expect(piSubagentApprovalScope(foreign, 'current-handle', process.pid, 'other-session'))
        .resolves.toBe('refused');
    });

    it('keeps polling a queued foreign launch active while querying its owner asynchronously', async () => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
      Object.defineProperty(process, 'platform', { ...original, value: 'win32' });
      restores.push(() => Object.defineProperty(process, 'platform', original));
      const ownerPid = nextOwnerPid++;
      stubAliveOwner(ownerPid);
      const started = nowSec() - 600;
      const root = await makeRoot();
      const launch = status('123e4567-e89b-42d3-a456-4266141740e1', {
        state: 'queued', runnerInstanceId: 'launch-pending-fixture', runnerPid: undefined,
        runtimeOwnerId: foreignOwnerId(ownerPid, started),
      });
      await writeStatus(root, launch);
      childProcess.asyncProbe = async () => ({ stdout: String(started), stderr: '' });
      childProcess.spawnSync.mockClear();
      const collect = async () => {
        const found = [];
        for await (const item of scanPiSubagentRuns(root, { latestPerTask: true })) found.push(item.runId);
        return found;
      };
      await expect(collect()).resolves.toEqual([launch.runId]);
      await expect(listPiSubagentRunDiagnostics(root)).resolves.toEqual([]);
      expect(childProcess.spawnSync).not.toHaveBeenCalled();
      childProcess.asyncProbe = async () => ({ stdout: String(nowSec() - 5), stderr: '' });
      await expect(collect()).resolves.toEqual([]);
      await expect(listPiSubagentRunDiagnostics(root)).resolves.toEqual([
        expect.objectContaining({ runId: launch.runId, kind: 'stale' }),
      ]);
    });

    it('round-trips the minted id and still parses the legacy two-part form', () => {
      const identity = piSubagentOwnerIdentity(piSubagentRuntimeOwnerId(process.pid, 'scope-mine'));
      expect(identity?.pid).toBe(process.pid);
      expect(identity?.startTimeSec).toBeGreaterThan(0);
      expect(Math.abs((identity?.startTimeSec ?? 0) - (nowSec() - Math.round(process.uptime()))))
        .toBeLessThanOrEqual(2);
      expect(piSubagentOwnerIdentity('4242:scope-legacy')).toEqual({ pid: 4242 });
      expect(piSubagentOwnerHostPid('4242:scope-legacy')).toBe(4242);
      expect(piSubagentOwnerHostPid(piSubagentRuntimeOwnerId(process.pid, 'x'))).toBe(process.pid);
      expect(piSubagentOwnerIdentity('not-an-owner')).toBeNull();
    });

    it('keeps the owner id stable when later start-time samples cross a rounding boundary', () => {
      const nowSpy = vi.spyOn(Date, 'now')
        .mockReturnValueOnce(1_700_000_100_499)
        .mockReturnValueOnce(1_700_000_100_501);
      const uptimeSpy = vi.spyOn(process, 'uptime').mockReturnValue(100);
      restores.push(() => nowSpy.mockRestore(), () => uptimeSpy.mockRestore());

      const first = piSubagentRuntimeOwnerId(process.pid, 'scope-stable');
      const second = piSubagentRuntimeOwnerId(process.pid, 'scope-stable');

      expect(second).toBe(first);
    });

    it('treats a recycled pid as a dead owner, so the orphan stays reclaimable', async () => {
      const ownerPid = nextOwnerPid++;
      stubAliveOwner(ownerPid);
      stubStartProbe(nowSec() - 30);
      const owner = foreignOwnerId(ownerPid, nowSec() - 86_400);

      expect(piSubagentControlOwnership(run(owner), process.pid)).toBe('orphaned');
      expect(canHostControlPiSubagentRun(run(owner), process.pid)).toBe(true);

      const agentHome = await makeRoot();
      const root = piSubagentRunRoot(agentHome, 'session-1');
      const runId = '123e4567-e89b-42d3-a456-426614174091';
      await writeStatus(root, status(runId, { runtimeOwnerId: owner }));
      await expect(stopAllPiSubagentRunsForExit(agentHome, 150, { hostPid: process.pid }))
        .resolves.toBe(false);
      await expect(readControls(root, runId)).resolves.toEqual([
        expect.objectContaining({ action: 'stop' }),
      ]);
    });

    it('never steals a run from an instance whose start time still matches', async () => {
      const ownerPid = nextOwnerPid++;
      const startTimeSec = nowSec() - 600;
      stubAliveOwner(ownerPid);
      stubStartProbe(startTimeSec);
      const owner = foreignOwnerId(ownerPid, startTimeSec);

      expect(piSubagentControlOwnership(run(owner), process.pid)).toBe('foreign-live');
      expect(canHostControlPiSubagentRun(run(owner), process.pid)).toBe(false);

      const agentHome = await makeRoot();
      const root = piSubagentRunRoot(agentHome, 'session-1');
      const runId = '123e4567-e89b-42d3-a456-426614174092';
      await writeStatus(root, status(runId, { runtimeOwnerId: owner }));
      await expect(stopAllPiSubagentRunsForExit(agentHome, 150, { hostPid: process.pid }))
        .resolves.toBe(true);
      await expect(readdir(path.join(root, runId))).resolves.toEqual(['status.json']);
    });

    it('keeps a legacy id conservative: a live pid is still a live owner', () => {
      const ownerPid = nextOwnerPid++;
      stubAliveOwner(ownerPid);
      stubStartProbe(nowSec() - 30);

      expect(piSubagentControlOwnership(run(`${ownerPid}:scope-foreign`), process.pid))
        .toBe('foreign-live');
      expect(childProcess.spawnSync).not.toHaveBeenCalled();
    });

    it('stays conservative when the start time cannot be read', () => {
      const ownerPid = nextOwnerPid++;
      stubAliveOwner(ownerPid);
      stubStartProbe(null);

      expect(piSubagentControlOwnership(run(foreignOwnerId(ownerPid, nowSec() - 86_400)), process.pid))
        .toBe('foreign-live');
    });

    it('probes a given owner pid once per pass, not once per run', async () => {
      const ownerPid = nextOwnerPid++;
      stubAliveOwner(ownerPid);
      stubStartProbe(nowSec() - 30);
      const owner = foreignOwnerId(ownerPid, nowSec() - 86_400);
      const agentHome = await makeRoot();
      const root = piSubagentRunRoot(agentHome, 'session-1');
      for (const suffix of ['a1', 'a2', 'a3']) {
        await writeStatus(root, status(`123e4567-e89b-42d3-a456-4266141740${suffix}`, {
          runtimeOwnerId: owner,
        }));
      }

      await expect(stopAllPiSubagentRunsForExit(agentHome, 0, { hostPid: process.pid }))
        .resolves.toBe(false);
      expect(childProcess.spawnSync).toHaveBeenCalledTimes(1);
    });

    it('checks a shared live owner asynchronously once per update poll and notices PID reuse', async () => {
      const ownerPid = nextOwnerPid++;
      stubAliveOwner(ownerPid);
      const started = nowSec() - 600;
      const agentHome = await makeRoot();
      const root = piSubagentRunRoot(agentHome, 'session-1');
      for (const runId of ['123e4567-e89b-42d3-a456-4266141740a5', '123e4567-e89b-42d3-a456-4266141740a6']) {
        await writeStatus(root, status(runId, {
          runtimeOwnerId: foreignOwnerId(ownerPid, started),
          updatedAt: Date.now(),
        }));
      }
      let startTimeOutput = process.platform === 'win32' ? String(started) : '10:00';
      const probe = vi.fn(async () => ({
        stdout: startTimeOutput,
        stderr: '',
      }));
      childProcess.asyncProbe = probe;
      const scope = { hostPid: process.pid };
      await expect(hasActivePiSubagentRuns(agentHome, scope)).resolves.toBe(false);
      expect(probe).toHaveBeenCalledTimes(1);
      startTimeOutput = process.platform === 'win32' ? String(nowSec() - 5) : '00:05';
      await expect(hasActivePiSubagentRuns(agentHome, scope)).resolves.toBe(true);
      expect(probe).toHaveBeenCalledTimes(2);
      expect(childProcess.spawnSync).not.toHaveBeenCalled();
    });

    it('re-probes on the next sweep, so a recycled pid cannot hide behind a memo', async () => {
      const ownerPid = nextOwnerPid++;
      stubAliveOwner(ownerPid);
      const startTimeSec = nowSec() - 600;
      stubStartProbe(startTimeSec);
      const owner = foreignOwnerId(ownerPid, startTimeSec);
      const agentHome = await makeRoot();
      const root = piSubagentRunRoot(agentHome, 'session-1');
      const runId = '123e4567-e89b-42d3-a456-4266141740d0';
      await writeStatus(root, status(runId, { runtimeOwnerId: owner }));

      await expect(stopAllPiSubagentRunsForExit(agentHome, 0, { hostPid: process.pid }))
        .resolves.toBe(true);
      expect(piSubagentControlOwnership(run(owner), process.pid)).toBe('foreign-live');

      stubStartProbe(nowSec() - 5);
      expect(piSubagentControlOwnership(run(owner), process.pid)).toBe('orphaned');
      await expect(stopAllPiSubagentRunsForExit(agentHome, 0, { hostPid: process.pid }))
        .resolves.toBe(false);
      await expect(readControls(root, runId)).resolves.toEqual([
        expect.objectContaining({ action: 'stop' }),
      ]);
    });
  });

  describe('control ownership', () => {
    const foreignLivePid = process.ppid;
    const deadPid = 4_194_303;
    const run = (runtimeOwnerId?: string): PiSubagentRunStatus =>
      status('123e4567-e89b-42d3-a456-426614174070', { runtimeOwnerId });

    it('allows this process to control its own run', () => {
      const owned = run(piSubagentRuntimeOwnerId(process.pid, 'scope-mine'));
      expect(piSubagentControlOwnership(owned, process.pid)).toBe('self');
      expect(canHostControlPiSubagentRun(owned, process.pid)).toBe(true);
    });

    it('allows recovering a run orphaned by a dead instance', () => {
      const orphan = run(piSubagentRuntimeOwnerId(deadPid, 'scope-crashed'));
      expect(piSubagentControlOwnership(orphan, process.pid)).toBe('orphaned');
      expect(canHostControlPiSubagentRun(orphan, process.pid)).toBe(true);
    });

    it('allows a run whose owner cannot be attributed', () => {
      for (const ownerId of ['owner-a', undefined]) {
        const legacy = run(ownerId);
        expect(piSubagentControlOwnership(legacy, process.pid)).toBe('unattributable');
        expect(canHostControlPiSubagentRun(legacy, process.pid)).toBe(true);
      }
    });

    it('refuses a run owned by another live instance, and stays stable on repeat', () => {
      const foreign = run(piSubagentRuntimeOwnerId(foreignLivePid, 'scope-foreign'));
      expect(piSubagentControlOwnership(foreign, process.pid)).toBe('foreign-live');
      expect(canHostControlPiSubagentRun(foreign, process.pid)).toBe(false);
      expect(canHostControlPiSubagentRun(foreign, process.pid)).toBe(false);
    });
  });

  describe('agent-home sweeps scoped to the owning host process', () => {
    const foreignLivePid = process.ppid;
    const deadPid = 4_194_303;
    const live = (): { updatedAt: number } => ({ updatedAt: Date.now() });

    async function homeWithRuns(): Promise<{ agentHome: string; root: string }> {
      const agentHome = await makeRoot();
      const root = piSubagentRunRoot(agentHome, 'session-1');
      return { agentHome, root };
    }

    it('leaves a live foreign instance\'s run alone on the awaited exit sweep', async () => {
      const { agentHome, root } = await homeWithRuns();
      const mine = '123e4567-e89b-42d3-a456-426614174060';
      const foreign = '123e4567-e89b-42d3-a456-426614174061';
      await writeStatus(root, status(mine, {
        runtimeOwnerId: piSubagentRuntimeOwnerId(process.pid, 'scope-mine'),
        ...live(),
      }));
      await writeStatus(root, status(foreign, {
        runtimeOwnerId: piSubagentRuntimeOwnerId(foreignLivePid, 'scope-foreign'),
        ...live(),
      }));

      await expect(stopAllPiSubagentRunsForExit(agentHome, 150, { hostPid: process.pid }))
        .resolves.toBe(false);

      await expect(readControls(root, mine)).resolves.toEqual([
        expect.objectContaining({ action: 'stop' }),
      ]);
      await expect(readdir(path.join(root, foreign))).resolves.toEqual(['status.json']);
    });

    it('still sweeps an orphan whose owning process is gone', async () => {
      const { agentHome, root } = await homeWithRuns();
      const orphan = '123e4567-e89b-42d3-a456-426614174062';
      await writeStatus(root, status(orphan, {
        runtimeOwnerId: piSubagentRuntimeOwnerId(deadPid, 'scope-crashed'),
        ...live(),
      }));

      await expect(stopAllPiSubagentRunsForExit(agentHome, 150, { hostPid: process.pid }))
        .resolves.toBe(false);
      await expect(readControls(root, orphan)).resolves.toEqual([
        expect.objectContaining({ action: 'stop' }),
      ]);
    });

    it('fails closed on a legacy owner id that carries no host prefix', async () => {
      const { agentHome, root } = await homeWithRuns();
      const legacy = '123e4567-e89b-42d3-a456-426614174063';
      await writeStatus(root, status(legacy, { runtimeOwnerId: 'owner-a', ...live() }));

      await expect(stopAllPiSubagentRunsForExit(agentHome, 150, { hostPid: process.pid }))
        .resolves.toBe(false);
      await expect(readControls(root, legacy)).resolves.toEqual([
        expect.objectContaining({ action: 'stop' }),
      ]);
    });

    it('applies the same scope to the synchronous force-quit sweep and the busy probe', async () => {
      const { agentHome, root } = await homeWithRuns();
      const mine = '123e4567-e89b-42d3-a456-426614174064';
      const foreign = '123e4567-e89b-42d3-a456-426614174065';
      await writeStatus(root, status(foreign, {
        runtimeOwnerId: piSubagentRuntimeOwnerId(foreignLivePid, 'scope-foreign'),
        ...live(),
      }));

      expect(hasActivePiSubagentRunsSync(agentHome, { hostPid: process.pid })).toBe(false);
      expect(requestStopAllPiSubagentRunsSync(agentHome, { hostPid: process.pid })).toBe(0);
      expect(hasActivePiSubagentRunsSync(agentHome)).toBe(true);

      await writeStatus(root, status(mine, {
        runtimeOwnerId: piSubagentRuntimeOwnerId(process.pid, 'scope-mine'),
        ...live(),
      }));
      expect(hasActivePiSubagentRunsSync(agentHome, { hostPid: process.pid })).toBe(true);
      expect(requestStopAllPiSubagentRunsSync(agentHome, { hostPid: process.pid })).toBe(1);
      const control = JSON.parse(
        await readFile(path.join(root, mine, 'control.json'), 'utf8'),
      ) as { action: string };
      expect(control.action).toBe('stop');
      await expect(readdir(path.join(root, foreign))).resolves.toEqual(['status.json']);
    });
  });

  describe('verified runner reclaim', () => {
    const runId = '123e4567-e89b-42d3-a456-426614174080';
    const runnerPid = 424_242;
    const runnerScript = `/runs/${runId}/cindy-subagent-runner.cjs`;
    const restores: Array<() => void> = [];

    function usePlatform(value: NodeJS.Platform): void {
      const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
      Object.defineProperty(process, 'platform', { ...original, value });
      restores.push(() => Object.defineProperty(process, 'platform', original));
    }

    let sentSignals: Array<NodeJS.Signals | number | 'unknown'> = [];
    let sentKillPids: number[] = [];
    const killSignals = (): Array<NodeJS.Signals | number | 'unknown'> => sentSignals;

    function stubKill(options: { reapedByKill?: boolean } = {}): void {
      const real = process.kill.bind(process);
      sentSignals = [];
      sentKillPids = [];
      let reaped = false;
      const spy = vi.spyOn(process, 'kill').mockImplementation(
        ((pid: number, signal?: NodeJS.Signals | number) => {
          if (Math.abs(pid) !== runnerPid) return real(pid, signal);
          if (signal === 0) {
            if (!reaped) return true;
            throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
          }
          sentKillPids.push(pid);
          sentSignals.push(signal ?? 'unknown');
          if (options.reapedByKill) reaped = true;
          return true;
        }) as typeof process.kill,
      );
      restores.push(() => spy.mockRestore());
    }

    function stubProbes(options: {
      aliveProbes: number;
      taskkill?: SpawnSyncStub;
      deadCommandLine?: string;
    }): void {
      let probes = 0;
      childProcess.spawnSync.mockImplementation((...args: unknown[]) => {
        if (args[0] === 'taskkill') return options.taskkill ?? { status: 0 };
        probes += 1;
        return {
          status: 0,
          stdout: probes <= options.aliveProbes
            ? `node ${runnerScript} config.json`
            : options.deadCommandLine ?? '',
        };
      });
    }

    const runner = (overrides: Partial<PiSubagentRunStatus> = {}): PiSubagentRunStatus =>
      status(runId, { runnerPid, runnerScript, ...overrides });

    afterEach(() => {
      restores.splice(0).forEach((restore) => restore());
      childProcess.probeDelayMs = 0;
      childProcess.spawnSync.mockReset();
      childProcess.spawnSync.mockImplementation((..._args: unknown[]) => ({ status: 0, stdout: '' }));
    });

    it.each([
      ['a non-zero exit status', { status: 1 }],
      ['a spawn error', { status: null, error: new Error('spawn taskkill ENOENT') }],
      ['a timeout', { status: null, error: new Error('ETIMEDOUT') }],
    ])('reports failure when taskkill fails with %s and the runner survives', async (_label, taskkill) => {
      usePlatform('win32');
      stubKill();
      stubProbes({ aliveProbes: Number.MAX_SAFE_INTEGER, taskkill });

      await expect(killVerifiedPiSubagentRunner(runner())).resolves.toBe(false);
    });

    it('reports success when taskkill claims failure but the runner is actually gone', async () => {
      usePlatform('win32');
      stubKill({ reapedByKill: true });
      stubProbes({ aliveProbes: 1, taskkill: { status: 1 } });

      await expect(killVerifiedPiSubagentRunner(runner())).resolves.toBe(true);
    });

    it('treats a runner that exits during the command-line probe as gone', async () => {
      usePlatform('linux');
      const real = process.kill.bind(process);
      let liveChecks = 0;
      sentSignals = [];
      sentKillPids = [];
      const spy = vi.spyOn(process, 'kill').mockImplementation(
        ((pid: number, signal?: NodeJS.Signals | number) => {
          if (Math.abs(pid) !== runnerPid) return real(pid, signal);
          if (signal === 0) {
            liveChecks += 1;
            if (liveChecks === 1) return true;
            throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
          }
          sentKillPids.push(pid);
          sentSignals.push(signal ?? 'unknown');
          return true;
        }) as typeof process.kill,
      );
      restores.push(() => spy.mockRestore());
      stubProbes({ aliveProbes: 0 });

      await expect(killVerifiedPiSubagentRunner(runner())).resolves.toBe(true);
      expect(killSignals()).toEqual([]);
    });

    it('treats a zombie left by the kill as reclaimed', async () => {
      usePlatform('linux');
      stubKill();
      stubProbes({ aliveProbes: 1, deadCommandLine: '[node] <defunct>' });

      await expect(killVerifiedPiSubagentRunner(runner())).resolves.toBe(true);
    });

    it('reports failure when the runner survives the kill', async () => {
      usePlatform('linux');
      stubKill();
      stubProbes({ aliveProbes: Number.MAX_SAFE_INTEGER });

      await expect(killVerifiedPiSubagentRunner(runner())).resolves.toBe(false);
      expect(childProcess.spawnSync.mock.calls.length).toBeGreaterThan(1);
    });

    it('signals the runner pid with SIGTERM before SIGKILL and never a process group', async () => {
      usePlatform('linux');
      stubKill();
      stubProbes({ aliveProbes: Number.MAX_SAFE_INTEGER });

      await expect(killVerifiedPiSubagentRunner(runner())).resolves.toBe(false);
      expect(sentKillPids.length).toBeGreaterThan(0);
      expect(sentKillPids.every((pid) => pid > 0)).toBe(true);
      expect(killSignals()[0]).toBe('SIGTERM');
      expect(killSignals()).toContain('SIGKILL');
    });

    it('waits after SIGKILL until the runner is gone', async () => {
      usePlatform('linux');
      stubKill();
      let postKillProbes = 0;
      childProcess.spawnSync.mockImplementation((...args: unknown[]) => {
        if (args[0] === 'taskkill') return { status: 0 };
        const killed = killSignals().includes('SIGKILL');
        if (!killed) return { status: 0, stdout: `node ${runnerScript} config.json` };
        postKillProbes += 1;
        return {
          status: 0,
          stdout: postKillProbes <= 1 ? `node ${runnerScript} config.json` : 'other-process',
        };
      });

      await expect(killVerifiedPiSubagentRunner(runner())).resolves.toBe(true);
      expect(killSignals()[0]).toBe('SIGTERM');
      expect(killSignals()).toContain('SIGKILL');
      expect(postKillProbes).toBeGreaterThan(1);
    });

    it('does not report an account-boundary sweep as complete while a runner survives', async () => {
      const root = await makeRoot();
      usePlatform('linux');
      stubKill();
      stubProbes({ aliveProbes: Number.MAX_SAFE_INTEGER });
      await writeStatus(root, runner({ updatedAt: Date.now() }));

      await expect(stopPiSubagentRunsForAccountBoundary(root, { timeoutMs: 0 }))
        .resolves.toBe(false);
    });

    describe('deleting a parent task whose runner ignores its mailbox', () => {
      it('escalates to a verified kill and only then removes the files', async () => {
        const root = await makeRoot();
        usePlatform('linux');
        stubKill({ reapedByKill: true });
        stubProbes({ aliveProbes: Number.MAX_SAFE_INTEGER });
        await writeStatus(root, runner({ updatedAt: Date.now() }));

        await expect(stopAndRemovePiSubagentRuns(root, 0)).resolves.toBe(true);

        expect(killSignals()).toContain('SIGTERM');
        expect(existsSync(root)).toBe(false);
      });

      it('leaves the metadata alone when the runner cannot be identified', async () => {
        const root = await makeRoot();
        usePlatform('linux');
        stubKill();
        stubProbes({ aliveProbes: 0 });
        await writeStatus(root, status(runId, { updatedAt: Date.now() }));

        await expect(stopAndRemovePiSubagentRuns(root, 0)).resolves.toBe(false);

        expect(existsSync(path.join(root, runId, 'status.json'))).toBe(true);
        expect(killSignals()).toEqual([]);
      });

      it('still removes a root whose runs are all terminal without signalling anything', async () => {
        const root = await makeRoot();
        usePlatform('linux');
        stubKill();
        stubProbes({ aliveProbes: Number.MAX_SAFE_INTEGER });
        await writeStatus(root, runner({ state: 'completed', updatedAt: Date.now() }));

        await expect(stopAndRemovePiSubagentRuns(root, 0)).resolves.toBe(true);

        expect(existsSync(root)).toBe(false);
        expect(killSignals()).toEqual([]);
      });
    });

    describe('reclaim budget', () => {
      const pids = [940_001, 940_002, 940_003, 940_004];

      function stubRunnerLiveness(reapedByKill: boolean): void {
        const real = process.kill.bind(process);
        const dead = new Set<number>();
        const spy = vi.spyOn(process, 'kill').mockImplementation(
          ((pid: number, signal?: NodeJS.Signals | number) => {
            const target = Math.abs(pid);
            if (!pids.includes(target)) return real(pid, signal);
            if (signal === 0) {
              if (dead.has(target)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
              return true;
            }
            if (reapedByKill) dead.add(target);
            return true;
          }) as typeof process.kill,
        );
        restores.push(() => spy.mockRestore());
      }

      function stubSlowProbes(delayMs: number): void {
        childProcess.probeDelayMs = delayMs;
        restores.push(() => { childProcess.probeDelayMs = 0; });
        childProcess.spawnSync.mockImplementation((...args: unknown[]) => {
          const flat = (args[1] as string[] | undefined) ?? [];
          const pid = flat
            .map((arg) => (/^\d+$/.test(arg) ? arg : (/ProcessId=(\d+)/.exec(arg)?.[1] ?? '')))
            .find((value) => value.length > 0) ?? '';
          return { status: 0, stdout: `node /runs/runner-${pid}.cjs config.json` };
        });
      }

      async function homeWithRunners(count: number): Promise<string> {
        const agentHome = await makeRoot();
        const root = piSubagentRunRoot(agentHome, 'session-1');
        for (let index = 0; index < count; index += 1) {
          const pid = pids[index]!;
          await writeStatus(root, status(`123e4567-e89b-42d3-a456-42661417${4200 + index}`, {
            runnerPid: pid,
            runnerScript: `/runs/runner-${pid}.cjs`,
            updatedAt: Date.now(),
          }));
        }
        return agentHome;
      }

      it('reclaims several runners concurrently rather than one after another', async () => {
        usePlatform('linux');
        stubRunnerLiveness(true);
        stubSlowProbes(150);
        const agentHome = await homeWithRunners(4);

        const startedAt = Date.now();
        await expect(stopAllPiSubagentRunsForExit(agentHome, 0, {
          killUnresponsiveRunners: true,
          killBudgetMs: 5_000,
        })).resolves.toBe(true);
        expect(Date.now() - startedAt).toBeLessThan(150 * 4);
      });

      it('reports the runners it could not finish inside the budget', async () => {
        usePlatform('linux');
        stubRunnerLiveness(false);
        stubSlowProbes(5_000);
        const agentHome = await homeWithRunners(2);

        await expect(stopAllPiSubagentRunsForExit(agentHome, 0, {
          killUnresponsiveRunners: true,
          killBudgetMs: 200,
        })).resolves.toBe(false);
      });
    });

    describe('runs whose status cannot be read', () => {
      async function homeWithUnreadableRun(write: (dir: string) => Promise<void>): Promise<string> {
        const agentHome = await makeRoot();
        const dir = path.join(piSubagentRunRoot(agentHome, 'session-1'), runId);
        await mkdir(dir, { recursive: true });
        await write(dir);
        return agentHome;
      }

      const cases: Array<[string, (dir: string) => Promise<void>]> = [
        ['is missing entirely', async () => {}],
        ['is not valid JSON', async (dir) => writeFile(path.join(dir, 'status.json'), '{broken')],
        [
          'exceeds the readable size bound',
          async (dir) => writeFile(path.join(dir, 'status.json'), 'x'.repeat(3 * 1024 * 1024)),
        ],
      ];

      it.each(cases)('reports the boundary as incomplete when status %s', async (_label, write) => {
        usePlatform('linux');
        stubKill();
        stubProbes({ aliveProbes: 0 });
        const agentHome = await homeWithUnreadableRun(write);

        await expect(stopAllPiSubagentRunsForExit(agentHome, 0, { killUnresponsiveRunners: true }))
          .resolves.toBe(false);
      });

      async function terminalReceiptHome(write: (dir: string) => Promise<void>) {
        fsKnobs.isolateProcfs = true;
        childProcess.spawnSync.mockImplementation(() => ({ status: 0, stdout: inventory(['node unrelated.js']) }));
        const agentHome = await homeWithUnreadableRun(write);
        const root = piSubagentRunRoot(agentHome, 'session-1');
        const dir = path.join(root, runId);
        const task = { childId: 'child-1', sessionId: 'native-1', agent: 'scout' };
        const config = {
          version: 1, runId, runDir: dir, taskId: 'tool-1', parentSessionId: 'session-1',
          cwd: dir, binary: 'pi', tasks: [task],
        };
        const result = {
          version: 1, runId, taskId: 'tool-1', state: 'completed', completedAt: 100,
          tasks: [{ ...task, status: 'completed', output: 'original result' }],
        };
        await writeFile(path.join(dir, 'config.json'), JSON.stringify(config));
        await writeFile(path.join(dir, 'result.json'), JSON.stringify(result));
        await writeFile(path.join(dir, 'transcript.jsonl'), 'original transcript\n');
        return { agentHome, root, dir, config, result };
      }

      function inventory(commands: string[]): string {
        return process.platform === 'win32'
          ? JSON.stringify({ complete: true, count: commands.length, commands })
          : commands.map((command, i) => `${100 + i} ${command}`).join('\n');
      }

      it.each([false, true])('shares the global recovery budget while last-root child alive is %s', async activeLast => {
        usePlatform('win32');
        const { agentHome, config, result } = await terminalReceiptHome(async () => {});
        for (const parent of ['session-2', 'session-3']) {
          const dir = path.join(piSubagentRunRoot(agentHome, parent), runId);
          await mkdir(dir, { recursive: true });
          const tasks = [{ ...config.tasks[0]!, sessionId: `native-${parent}` }];
          await writeFile(path.join(dir, 'config.json'), JSON.stringify({ ...config, parentSessionId: parent, runDir: dir, tasks }));
          await writeFile(path.join(dir, 'result.json'), JSON.stringify({ ...result, tasks: tasks.map(task => ({ ...task, status: 'completed' })) }));
        }
        let now = Date.now();
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
        childProcess.spawnSync.mockClear();
        childProcess.spawnSync.mockImplementation(() => {
          now += 4_000;
          return { status: 0, stdout: inventory([activeLast ? 'pi --session-id native-session-3' : 'node unrelated.js']) };
        });
        try {
          await expect(stopAllPiSubagentRunsForExit(agentHome, 0, { killUnresponsiveRunners: true, killBudgetMs: 8_000 }))
            .resolves.toBe(!activeLast);
          expect(childProcess.spawnSync).toHaveBeenCalledTimes(activeLast ? 2 : 1);
        } finally { clock.mockRestore(); }
      });

      it.each(['runner', 'orphan child'])('keeps a terminal receipt in scope while its %s is alive', async kind => {
        const { agentHome, dir, config } = await terminalReceiptHome(async () => {});
        const command = kind === 'runner'
          ? `node ${path.join(dir, 'runner.cjs')} ${path.join(dir, 'config.json')}`
          : `pi --mode rpc --session-id ${config.tasks[0]!.sessionId}`;
        childProcess.spawnSync.mockImplementation(() => ({ status: 0, stdout: inventory([command]) }));
        await expect(stopAllPiSubagentRunsForExit(agentHome, 0, { killUnresponsiveRunners: true })).resolves.toBe(false);
        expect(childProcess.spawnSync.mock.calls.some(call => call[0] === 'taskkill')).toBe(false);
        childProcess.spawnSync.mockImplementation(() => ({ status: 0, stdout: inventory(['node unrelated.js']) }));
        await expect(stopAllPiSubagentRunsForExit(agentHome, 0)).resolves.toBe(true);
      });

      it.each([
        ['empty output', { status: 0, stdout: '' }],
        ['malformed output', { status: 0, stdout: 'unreadable process list' }],
        ['failed probe', { status: 1, stdout: '' }],
        ['timeout or overflow', { error: new Error('process inventory unavailable') }],
      ] as const)('does not treat %s as process exit', async (_label, probe) => {
        const { agentHome } = await terminalReceiptHome(async () => {});
        childProcess.spawnSync.mockImplementation(() => probe);
        await expect(stopAllPiSubagentRunsForExit(agentHome, 0)).resolves.toBe(false);
      });

      it.each([false, true])('requires every Windows process command line even when complete is %s', async complete => {
        usePlatform('win32');
        const { agentHome } = await terminalReceiptHome(async () => {});
        childProcess.spawnSync.mockImplementation(() => ({
          status: 0, stdout: JSON.stringify({ complete, count: 2, commands: ['node unrelated.js'] }),
        }));
        await expect(stopAllPiSubagentRunsForExit(agentHome, 0)).resolves.toBe(false);
        childProcess.spawnSync.mockImplementation(() => ({ status: 0, stdout: inventory(['node unrelated.js']) }));
        await expect(stopAllPiSubagentRunsForExit(agentHome, 0)).resolves.toBe(true);
      });

      it('treats a finished Windows inventory with no command lines as absence', async () => {
        usePlatform('win32');
        const { root } = await terminalReceiptHome(async () => {});
        childProcess.spawnSync.mockImplementation(() => ({
          status: 0,
          stdout: JSON.stringify({ complete: true, count: 0, commands: [] }),
        }));
        await expect(stopPiSubagentRunsForAccountBoundary(root, { timeoutMs: 0 })).resolves.toBe(true);
        childProcess.spawnSync.mockImplementation(() => ({
          status: 0,
          stdout: JSON.stringify({ complete: false, count: 0, commands: [] }),
        }));
        await expect(stopPiSubagentRunsForAccountBoundary(root, { timeoutMs: 0 })).resolves.toBe(false);
      });

      const terminalReceiptCases = [
        ...cases,
        ['contains zero bytes', async (dir: string) => writeFile(path.join(dir, 'status.json'), Buffer.alloc(72_506))],
      ] satisfies typeof cases;
      it.each(terminalReceiptCases.flatMap(([label, write]) =>
        (['linux', 'win32'] as const).map(platform => [platform, label, write] as const),
      ))('on %s accepts a matching terminal receipt when status %s, without changing history', async (platform, _label, write) => {
        usePlatform(platform);
        if (platform === 'linux' && process.geteuid === undefined) {
          Object.defineProperty(process, 'geteuid', { configurable: true, value: () => 1000 });
          restores.push(() => { Reflect.deleteProperty(process, 'geteuid'); });
        }
        const { agentHome, root, dir } = await terminalReceiptHome(write);
        const files = ['config.json', 'status.json', 'result.json', 'transcript.jsonl'];
        const before = await Promise.all(files.map(file => readFile(path.join(dir, file)).catch(() => null)));
        await expect(stopAllPiSubagentRunsForExit(agentHome, 0, { hostPid: process.pid, killUnresponsiveRunners: true }))
          .resolves.toBe(true);
        await expect(stopPiSubagentRunsForAccountBoundary(root, { timeoutMs: 0 }))
          .resolves.toBe(true);
        const after = await Promise.all(files.map(file => readFile(path.join(dir, file)).catch(() => null)));
        for (let index = 0; index < files.length; index += 1) {
          const original = before[index]!;
          const current = after[index]!;
          expect(current === null ? original === null : original !== null && current.equals(original), files[index])
            .toBe(true);
        }
        expect(existsSync(path.join(dir, 'controls'))).toBe(false);
      });

      it.each(['failed', 'stopped'])('also recognizes a complete %s receipt', async state => {
        const { agentHome, dir, result } = await terminalReceiptHome(async () => {});
        result.state = state;
        result.tasks[0]!.status = state;
        await writeFile(path.join(dir, 'result.json'), JSON.stringify(result));
        await expect(stopAllPiSubagentRunsForExit(agentHome, 0)).resolves.toBe(true);
      });

      it.each([
        ['another generation', { runId: '123e4567-e89b-42d3-a456-426614174099' }],
        ['another task', { taskId: 'other-tool' }],
        ['unfinished run', { state: 'running' }],
        ['missing child', { tasks: [] }],
        ['unfinished child', { tasks: [{ childId: 'child-1', sessionId: 'native-1', agent: 'scout', status: 'running' }] }],
        ['different child identity', { tasks: [{ childId: 'child-1', sessionId: 'other-native', agent: 'scout', status: 'completed' }] }],
      ])('refuses a receipt for %s', async (_label, patch) => {
        const { agentHome, dir, result } = await terminalReceiptHome(async () => {});
        await writeFile(path.join(dir, 'result.json'), JSON.stringify({ ...result, ...patch }));
        await expect(stopAllPiSubagentRunsForExit(agentHome, 0, { killUnresponsiveRunners: true }))
          .resolves.toBe(false);
      });

      it('refuses a receipt detached from its original run directory', async () => {
        const { agentHome, dir, config } = await terminalReceiptHome(async () => {});
        await writeFile(path.join(dir, 'config.json'), JSON.stringify({ ...config, runDir: path.dirname(dir) }));
        await expect(stopAllPiSubagentRunsForExit(agentHome, 0)).resolves.toBe(false);
      });

      it('does not follow a linked terminal result', async context => {
        const { agentHome, dir } = await terminalReceiptHome(async () => {});
        const resultFile = path.join(dir, 'result.json');
        const outside = path.join(agentHome, 'outside-result.json');
        await writeFile(outside, await readFile(resultFile));
        await rm(resultFile);
        try {
          await symlink(outside, resultFile, 'file');
        } catch (error) {
          if (['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS'].includes((error as NodeJS.ErrnoException).code ?? '')) {
            context.skip();
            return;
          }
          throw error;
        }
        await expect(stopAllPiSubagentRunsForExit(agentHome, 0)).resolves.toBe(false);
      });

      it('does not replace a readable live status with the result artifact', async () => {
        const { agentHome, root } = await terminalReceiptHome(async () => {});
        await writeStatus(root, status(runId, { updatedAt: Date.now() }));
        await expect(stopAllPiSubagentRunsForExit(agentHome, 0)).resolves.toBe(false);
      });

      it.each(cases)('keeps refusing when the result artifact %s', async (_label, write) => {
        const { agentHome, dir } = await terminalReceiptHome(async () => {});
        await rm(path.join(dir, 'result.json'));
        await write(dir);
        const bytes = await readFile(path.join(dir, 'status.json')).catch(() => null);
        await rm(path.join(dir, 'status.json'), { force: true });
        if (bytes) await writeFile(path.join(dir, 'result.json'), bytes);
        await expect(stopAllPiSubagentRunsForExit(agentHome, 0, { killUnresponsiveRunners: true }))
          .resolves.toBe(false);
      });

      describe('corrupt status without a terminal receipt (crash/power-loss recovery)', () => {
        async function crashedRunHome(
          writeStatusBytes: (dir: string) => Promise<void>,
          configPatch: Record<string, unknown> = {},
        ) {
          fsKnobs.isolateProcfs = true;
          childProcess.spawnSync.mockImplementation(() => ({
            status: 0,
            stdout: inventory(['node unrelated.js']),
          }));
          const agentHome = await homeWithUnreadableRun(writeStatusBytes);
          const root = piSubagentRunRoot(agentHome, 'session-1');
          const dir = path.join(root, runId);
          const task = { childId: `${runId}-1`, sessionId: `${runId}-1`, agent: 'scout', title: 'secret user title' };
          const config = {
            version: 1,
            runId,
            runDir: dir,
            taskId: 'tool-crash-1',
            parentSessionId: 'session-1',
            cwd: dir,
            binary: 'pi',
            title: 'secret task title',
            description: 'secret prompt body',
            tasks: [task],
            ...configPatch,
          };
          await writeFile(path.join(dir, 'config.json'), JSON.stringify(config));
          await writeFile(path.join(dir, 'transcript.jsonl'), 'original transcript\n');
          return { agentHome, root, dir, config };
        }

        const corruptPayloads: Array<[string, 'all-zero' | 'empty' | 'invalid-json' | 'invalid-schema', Buffer]> = [
          ['all-zero bytes (13,724 NULs)', 'all-zero', Buffer.alloc(13_724)],
          ['empty file (0 bytes)', 'empty', Buffer.alloc(0)],
          ['truncated JSON', 'invalid-json', Buffer.from('{"version":1,"runId":', 'utf8')],
          ['invalid JSON', 'invalid-json', Buffer.from('{broken', 'utf8')],
          ['invalid status schema', 'invalid-schema', Buffer.from('{"version":999}', 'utf8')],
        ];

        it.each(corruptPayloads.flatMap(([label, reason, payload]) =>
          (['linux', 'win32'] as const).map((platform) => [platform, label, reason, payload] as const),
        ))(
          'on %s backs up and recovers %s without result.json when no matching process is running',
          async (platform, _label, expectedReason, payload) => {
            usePlatform(platform);
            if (platform === 'linux' && process.geteuid === undefined) {
              Object.defineProperty(process, 'geteuid', { configurable: true, value: () => 1000 });
              restores.push(() => { Reflect.deleteProperty(process, 'geteuid'); });
            }
            const { agentHome, dir } = await crashedRunHome(async (runDir) => {
              await writeFile(path.join(runDir, 'status.json'), payload);
            });
            const syncDirectory = vi.fn(async () => {});
            fsKnobs.runDirectoryHandle = { path: dir, sync: syncDirectory };
            const recovered: Array<{ runId: string; reason: string; sizeBytes: number; backupFileName: string }> = [];

            await expect(
              stopAllPiSubagentRunsForExit(agentHome, 0, {
                hostPid: process.pid,
                killUnresponsiveRunners: true,
                onCorruptRunRecovered: (info) => recovered.push(info),
              }),
            ).resolves.toBe(true);
            expect(syncDirectory).toHaveBeenCalledTimes(platform === 'linux' ? 1 : 0);

            const entries = await readdir(dir);
            const backupNames = entries.filter((name) => name.startsWith('status.json.corrupt-'));
            expect(backupNames).toHaveLength(1);
            const backupBytes = await readFile(path.join(dir, backupNames[0]!));
            expect(backupBytes.equals(payload)).toBe(true);

            const nextStatus = JSON.parse(await readFile(path.join(dir, 'status.json'), 'utf8')) as PiSubagentRunStatus;
            expect(nextStatus.state).toBe('failed');
            expect(nextStatus.runId).toBe(runId);
            expect(nextStatus.taskId).toBe('tool-crash-1');
            expect(nextStatus.tasks).toHaveLength(1);
            expect(nextStatus.tasks[0]?.status).toBe('failed');

            expect(await readFile(path.join(dir, 'transcript.jsonl'), 'utf8')).toBe('original transcript\n');

            await expect(hasActivePiSubagentRuns(agentHome, { hostPid: process.pid })).resolves.toBe(false);
            expect(hasActivePiSubagentRunsSync(agentHome, { hostPid: process.pid })).toBe(false);

            expect(recovered).toEqual([
              {
                runId,
                reason: expectedReason,
                sizeBytes: payload.byteLength,
                backupFileName: backupNames[0]!,
              },
            ]);
            expect(JSON.stringify(recovered)).not.toContain('secret');
          },
        );

        it('leaves the original status in place if recovery stops before publishing the replacement', async () => {
          usePlatform('win32');
          const payload = Buffer.alloc(13_724);
          const { agentHome, dir } = await crashedRunHome(
            (runDir) => writeFile(path.join(runDir, 'status.json'), payload),
          );
          const statusFile = path.join(dir, 'status.json');
          const scope = { hostPid: process.pid };
          let interrupted: { original: Buffer | null; backup: Buffer } | undefined;
          fsKnobs.onOpen = async (file) => {
            if (!file.startsWith(`${statusFile}.tmp-`)) return;
            fsKnobs.onOpen = null;
            const backupName = (await readdir(dir)).find((name) => name.startsWith('status.json.corrupt-'));
            if (!backupName) throw new Error('Backup not published before replacement');
            interrupted = {
              original: await readFile(statusFile).catch(() => null),
              backup: await readFile(path.join(dir, backupName)),
            };
            throw Object.assign(new Error('Simulated interruption before replacing status'), { code: 'EIO' });
          };

          await expect(stopAllPiSubagentRunsForExit(agentHome, 0, scope)).resolves.toBe(false);
          expect(interrupted).toEqual({ original: payload, backup: payload });
          await expect(stopAllPiSubagentRunsForExit(agentHome, 0, scope)).resolves.toBe(true);
          expect(await listPiSubagentRuns(path.dirname(dir))).toContainEqual(expect.objectContaining({
            runId, state: 'failed',
          }));
        });

        it.each(['runner', 'orphan child'] as const)(
          'refuses recovery and keeps status untouched while matching %s is still alive',
          async (kind) => {
            usePlatform('linux');
            const payload = Buffer.alloc(13_724);
            const { agentHome, dir, config } = await crashedRunHome(async (runDir) => {
              await writeFile(path.join(runDir, 'status.json'), payload);
            });
            const liveCmd = kind === 'runner'
              ? `node ${dir}/runner.cjs ${dir}/config.json`
              : `pi --mode rpc --session-id ${config.tasks[0]!.sessionId}`;
            childProcess.spawnSync.mockImplementation(() => ({
              status: 0,
              stdout: inventory([liveCmd]),
            }));

            await expect(
              stopAllPiSubagentRunsForExit(agentHome, 0, {
                hostPid: process.pid,
                killUnresponsiveRunners: true,
              }),
            ).resolves.toBe(false);

            const entries = await readdir(dir);
            expect(entries.some((name) => name.startsWith('status.json.corrupt-'))).toBe(false);
            expect((await readFile(path.join(dir, 'status.json'))).equals(payload)).toBe(true);
          },
        );

        it('refuses recovery when the OS process inventory fails', async () => {
          usePlatform('linux');
          const payload = Buffer.alloc(13_724);
          const { agentHome, dir } = await crashedRunHome(async (runDir) => {
            await writeFile(path.join(runDir, 'status.json'), payload);
          });
          childProcess.spawnSync.mockImplementation(() => ({ status: 1, stdout: '' }));

          await expect(
            stopAllPiSubagentRunsForExit(agentHome, 0, {
              hostPid: process.pid,
              killUnresponsiveRunners: true,
            }),
          ).resolves.toBe(false);

          const entries = await readdir(dir);
          expect(entries.some((name) => name.startsWith('status.json.corrupt-'))).toBe(false);
          expect((await readFile(path.join(dir, 'status.json'))).equals(payload)).toBe(true);
        });

        it('refuses recovery when config.parentPid is still a live matching parent process', async () => {
          usePlatform('linux');
          const payload = Buffer.alloc(13_724);
          const ownStartSec = Math.round(Date.now() / 1000 - process.uptime());
          const { agentHome, dir } = await crashedRunHome(
            async (runDir) => {
              await writeFile(path.join(runDir, 'status.json'), payload);
            },
            { parentPid: process.pid, parentStartTimeSec: ownStartSec },
          );

          await expect(
            stopAllPiSubagentRunsForExit(agentHome, 0, {
              hostPid: process.pid,
              killUnresponsiveRunners: true,
            }),
          ).resolves.toBe(false);

          const entries = await readdir(dir);
          expect(entries.some((name) => name.startsWith('status.json.corrupt-'))).toBe(false);
        });

        it('skips a corrupt run owned by another live Cindy host without mutating its files', async () => {
          usePlatform('linux');
          const payload = Buffer.alloc(13_724);
          const foreignPid = process.ppid > 0 && process.ppid !== process.pid ? process.ppid : 1;
          const { agentHome, dir } = await crashedRunHome(
            async (runDir) => {
              await writeFile(path.join(runDir, 'status.json'), payload);
            },
            { runtimeOwnerId: `${foreignPid}:foreign-scope` },
          );

          await expect(
            stopAllPiSubagentRunsForExit(agentHome, 0, {
              hostPid: process.pid,
              killUnresponsiveRunners: true,
            }),
          ).resolves.toBe(true);

          const entries = await readdir(dir);
          expect(entries.some((name) => name.startsWith('status.json.corrupt-'))).toBe(false);
          expect((await readFile(path.join(dir, 'status.json'))).equals(payload)).toBe(true);
        });

        it('still refuses when both status.json and config.json are damaged', async () => {
          usePlatform('linux');
          const payload = Buffer.alloc(13_724);
          const { agentHome, dir } = await crashedRunHome(async (runDir) => {
            await writeFile(path.join(runDir, 'status.json'), payload);
          });
          await writeFile(path.join(dir, 'config.json'), Buffer.alloc(512));

          await expect(
            stopAllPiSubagentRunsForExit(agentHome, 0, {
              hostPid: process.pid,
              killUnresponsiveRunners: true,
            }),
          ).resolves.toBe(false);

          const entries = await readdir(dir);
          expect(entries.some((name) => name.startsWith('status.json.corrupt-'))).toBe(false);
        });

        it.each([
          { childId: undefined, sessionId: 'previous-generation-session', agent: 'scout' },
          { childId: 'child-1', sessionId: { invalid: true }, agent: 'scout' },
          { childId: 'child-1', sessionId: 'previous-generation-session', agent: undefined },
        ])('does not authorize handover or replace status with invalid task identities (%j)', async (task) => {
          usePlatform('win32');
          const payload = Buffer.alloc(32);
          const { agentHome, dir } = await crashedRunHome(
            (runDir) => writeFile(path.join(runDir, 'status.json'), payload),
            { tasks: [task] },
          );

          await expect(stopAllPiSubagentRunsForExit(agentHome, 0, {
            hostPid: process.pid,
            killUnresponsiveRunners: true,
          })).resolves.toBe(false);
          expect(await readFile(path.join(dir, 'status.json'))).toEqual(payload);
          expect((await readdir(dir)).filter((name) => name.startsWith('status.json.corrupt-'))).toEqual([]);
        });

        it('does not replace a completed newer generation with the recovered older generation', async () => {
          usePlatform('win32');
          const { agentHome, root, dir, config } = await crashedRunHome(
            (runDir) => writeFile(path.join(runDir, 'status.json'), Buffer.alloc(32)),
          );
          const now = Math.floor(Date.now() / 1000) * 1000;
          const oldLaunch = new Date(now - 60_000);
          await utimes(path.join(dir, 'config.json'), oldLaunch, oldLaunch);
          const newerRunId = '123e4567-e89b-42d3-a456-426614174077';
          await writeStatus(root, {
            version: 1,
            runId: newerRunId,
            taskId: config.taskId,
            parentSessionId: config.parentSessionId,
            runnerInstanceId: 'resumed-runner',
            startedAt: now - 40_000,
            updatedAt: now - 20_000,
            state: 'completed',
            tasks: [{ ...config.tasks[0]!, childId: `${newerRunId}-1`, status: 'completed' }],
          });

          await expect(stopAllPiSubagentRunsForExit(agentHome, 0, {
            hostPid: process.pid,
            killUnresponsiveRunners: true,
          })).resolves.toBe(true);
          const latest = [];
          for await (const run of scanPiSubagentRuns(root, { latestPerTask: true })) latest.push(run);
          expect(latest).toEqual([expect.objectContaining({ runId: newerRunId, state: 'completed' })]);
          expect(await listPiSubagentRuns(root)).toContainEqual(expect.objectContaining({
            runId, state: 'failed', startedAt: oldLaunch.getTime(),
          }));
        });
      });

      it('still reports success once every run is readable and reclaimed', async () => {
        usePlatform('linux');
        stubKill({ reapedByKill: true });
        stubProbes({ aliveProbes: 1 });
        const agentHome = await makeRoot();
        await writeStatus(
          piSubagentRunRoot(agentHome, 'session-1'),
          runner({ updatedAt: Date.now() }),
        );

        await expect(stopAllPiSubagentRunsForExit(agentHome, 0, { killUnresponsiveRunners: true }))
          .resolves.toBe(true);
      });
    });
  });

  describe('launch fence', () => {
    const runId = '123e4567-e89b-42d3-a456-4266141740e0';

    async function writeFenceFor(agentHome: string, hostPid: number): Promise<void> {
      await mkdir(path.dirname(piSubagentLaunchFencePath(agentHome, hostPid)), { recursive: true });
      await writeFile(
        piSubagentLaunchFencePath(agentHome, hostPid),
        `${JSON.stringify({ version: 1, hostPid, createdAt: Date.now() })}\n`,
      );
    }

    async function fenceHome(hostPid: number): Promise<string> {
      const agentHome = await makeRoot();
      await writeFenceFor(agentHome, hostPid);
      return agentHome;
    }

    it('refuses a resume while a run in the same task root is unreadable', async () => {
      const agentHome = await makeRoot();
      const root = piSubagentRunRoot(agentHome, 'session-1');
      await writeStatus(root, status(runId, { state: 'completed' }));
      const opaque = path.join(root, '123e4567-e89b-42d3-a456-4266141740c9');
      await mkdir(opaque, { recursive: true });
      await writeFile(path.join(opaque, 'status.json'), '{not-json');

      await expect(resumePiSubagentRun(root, 'tool-1', 'continue', {
        launchRunner: noopRunnerLaunch,
        env: {},
        runtimeOwnerId: 'owner-a',
        permissionSnapshot: { mode: 'ask', readOnlyRoots: [] },
      })).rejects.toThrow(/cannot be read right now/i);

      await writeFile(
        path.join(opaque, 'status.json'),
        `${JSON.stringify(status('123e4567-e89b-42d3-a456-4266141740c9', {
          taskId: 'other-tool', state: 'completed',
        }))}\n`,
      );
      await expect(resumePiSubagentRun(root, 'tool-1', 'continue', {
        launchRunner: noopRunnerLaunch,
        env: {},
        runtimeOwnerId: 'owner-a',
        permissionSnapshot: { mode: 'ask', readOnlyRoots: [] },
      })).rejects.not.toThrow(/cannot be read right now/i);
    });

    it('refuses a resume while this host holds the fence', async () => {
      const agentHome = await fenceHome(process.pid);
      const root = piSubagentRunRoot(agentHome, 'session-1');
      await writeStatus(root, status(runId, { state: 'completed' }));

      expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(true);
      await expect(resumePiSubagentRun(root, 'tool-1', 'continue', {
        launchRunner: noopRunnerLaunch,
        env: {},
        runtimeOwnerId: 'owner-a',
        permissionSnapshot: { mode: 'ask', readOnlyRoots: [] },
      })).rejects.toThrow(/restarting for an update/i);
    });

    it('ignores a fence owned by another instance or by a dead process', async () => {
      const deadHome = await fenceHome(4_194_303);
      expect(isPiSubagentLaunchFenceActive(deadHome, 4_194_303)).toBe(false);
      const foreignHome = await fenceHome(process.ppid);
      expect(isPiSubagentLaunchFenceActive(foreignHome, process.pid)).toBe(false);
    });

    it('counts a launch that published its run directory before the fence went up', async () => {
      const agentHome = await makeRoot();
      const root = piSubagentRunRoot(agentHome, 'session-1');
      await writeStatus(root, status(runId, {
        state: 'queued',
        runnerInstanceId: `launch-pending-${runId}`,
        runnerPid: undefined,
        startedAt: Date.now(),
        updatedAt: Date.now(),
      }));
      const release = await acquirePiSubagentLaunchFence(agentHome);

      expect(hasActivePiSubagentRunsSync(agentHome, { hostPid: process.pid })).toBe(true);
      await release();
    });

    describe('a fence that cannot be read', () => {
      it('blocks the resume path instead of reading as no fence', async () => {
        const agentHome = await makeRoot();
        const file = piSubagentLaunchFencePath(agentHome, process.pid);
        await mkdir(file, { recursive: true });
        try {
          expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(true);
        } finally {
          await rm(file, { recursive: true, force: true });
        }
        expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(false);
      });

      it('blocks on content that exists but does not parse', async () => {
        const agentHome = await makeRoot();
        const file = piSubagentLaunchFencePath(agentHome, process.pid);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, '{"version":1,');

        expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(true);
        await rm(file, { force: true });
      });

      it.skipIf(process.platform === 'win32' || (process.getuid?.() ?? 0) === 0)(
        'will not sweep away a fence it could not read',
        async () => {
          const agentHome = await makeRoot();
          const file = piSubagentLaunchFencePath(agentHome, process.pid);
          await mkdir(path.dirname(file), { recursive: true });
          await writeFile(file, JSON.stringify({ version: 1, hostPid: 4_194_303, createdAt: 1 }));
          await chmod(file, 0o000);

          await clearStalePiSubagentLaunchFence(agentHome);

          expect(existsSync(file)).toBe(true);
          await chmod(file, 0o600);
          await rm(file, { force: true });
        },
      );

      it('still sweeps away debris that is readable and malformed', async () => {
        const agentHome = await makeRoot();
        const file = piSubagentLaunchFencePath(agentHome, process.pid);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, 'not json at all');

        await clearStalePiSubagentLaunchFence(agentHome);

        expect(existsSync(file)).toBe(false);
      });
    });

    describe('overlapping boundaries in one process', () => {
      it('keeps the fence up until the last holder releases it', async () => {
        const agentHome = await makeRoot();
        const releaseFirst = await acquirePiSubagentLaunchFence(agentHome);
        const releaseSecond = await acquirePiSubagentLaunchFence(agentHome);

        await releaseFirst();
        expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(true);
        expect(existsSync(piSubagentLaunchFencePath(agentHome, process.pid))).toBe(true);

        await releaseSecond();
        expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(false);
        expect(existsSync(piSubagentLaunchFencePath(agentHome, process.pid))).toBe(false);
      });

      it('stays idempotent, so a double release cannot drop a live holder', async () => {
        const agentHome = await makeRoot();
        const releaseFirst = await acquirePiSubagentLaunchFence(agentHome);
        const releaseSecond = await acquirePiSubagentLaunchFence(agentHome);

        await releaseFirst();
        await releaseFirst();
        expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(true);

        await releaseSecond();
        expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(false);
      });

      it.each([
        ['the second holder finishes first', 'second-first'],
        ['the first holder finishes first', 'first-first'],
      ] as const)('composes two acquisitions that start in the same tick (%s)', async (_label, order) => {
        for (let iteration = 0; iteration < 16; iteration += 1) {
          const agentHome = await makeRoot();
          const firstAcquire = acquirePiSubagentLaunchFence(agentHome);
          const secondAcquire = acquirePiSubagentLaunchFence(agentHome);
          const [releaseFirst, releaseSecond] = await Promise.all([firstAcquire, secondAcquire]);
          const file = piSubagentLaunchFencePath(agentHome, process.pid);
          const [earlier, later] = order === 'second-first'
            ? [releaseSecond, releaseFirst]
            : [releaseFirst, releaseSecond];

          await earlier();
          expect(existsSync(file)).toBe(true);
          expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(true);

          await later();
          expect(existsSync(file)).toBe(false);
          expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(false);
        }
      });

      it.skipIf(process.platform === 'win32' || (process.getuid?.() ?? 0) === 0)(
        'gives back its reservation when the write fails under a concurrent holder',
        async () => {
          const agentHome = await makeRoot();
          const release = await acquirePiSubagentLaunchFence(agentHome);
          const file = piSubagentLaunchFencePath(agentHome, process.pid);
          const dir = path.dirname(file);
          await chmod(dir, 0o500);
          await expect(acquirePiSubagentLaunchFence(agentHome)).rejects.toThrow();
          await chmod(dir, 0o700);

          await release();

          expect(existsSync(file)).toBe(false);
        },
      );

      describe('a release that overlaps the next acquire', () => {
        async function heldRelease(agentHome: string): Promise<{
          releasing: Promise<void>;
          rmHeld: Promise<void>;
          letRmRun: () => void;
        }> {
          const release = await acquirePiSubagentLaunchFence(agentHome);
          let openHeld!: () => void;
          let letRmRun!: () => void;
          const rmHeld = new Promise<void>((resolve) => { openHeld = resolve; });
          fsKnobs.onRmHeld = openHeld;
          fsKnobs.holdRmOnce = new Promise<void>((resolve) => { letRmRun = resolve; });
          return { releasing: release(), rmHeld, letRmRun };
        }

        it('does not delete the fence the next boundary published', async () => {
          const agentHome = await makeRoot();
          const file = piSubagentLaunchFencePath(agentHome, process.pid);
          const held = await heldRelease(agentHome);
          await held.rmHeld;

          const acquiringNext = acquirePiSubagentLaunchFence(agentHome);
          await new Promise((resolve) => { setTimeout(resolve, 150); });
          held.letRmRun();
          const releaseNext = await acquiringNext;
          await held.releasing;

          expect(existsSync(file)).toBe(true);
          expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(true);

          await releaseNext();
          expect(existsSync(file)).toBe(false);
          expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(false);
        });

        it('leaves nothing behind when the overlapping acquire fails instead', async () => {
          const agentHome = await makeRoot();
          const file = piSubagentLaunchFencePath(agentHome, process.pid);
          const held = await heldRelease(agentHome);
          await held.rmHeld;

          fsKnobs.failWriteFileOnce = true;
          const acquiringNext = acquirePiSubagentLaunchFence(agentHome);
          await new Promise((resolve) => { setTimeout(resolve, 150); });
          held.letRmRun();
          await expect(acquiringNext).rejects.toThrow(/EPERM/);
          await held.releasing;

          expect(existsSync(file)).toBe(false);
          expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(false);
        });
      });

      describe('the stale sweep against this process own path', () => {
        async function writePreviousIncarnationFence(agentHome: string): Promise<string> {
          const file = piSubagentLaunchFencePath(agentHome, process.pid);
          await mkdir(path.dirname(file), { recursive: true });
          await writeFile(file, `${JSON.stringify({
            version: 1,
            hostPid: process.pid,
            hostStartTimeSec: 1,
            leaseId: 'previous-life',
            createdAt: 1,
          })}\n`);
          return file;
        }

        it('does not delete the fence a boundary published while its unlink was pending', async () => {
          const agentHome = await makeRoot();
          const file = await writePreviousIncarnationFence(agentHome);
          let openHeld!: () => void;
          let letRmRun!: () => void;
          const rmHeld = new Promise<void>((resolve) => { openHeld = resolve; });
          fsKnobs.onRmHeld = openHeld;
          fsKnobs.holdRmOnce = new Promise<void>((resolve) => { letRmRun = resolve; });

          const sweeping = clearStalePiSubagentLaunchFence(agentHome);
          await rmHeld;
          const acquiring = acquirePiSubagentLaunchFence(agentHome);
          await new Promise((resolve) => { setTimeout(resolve, 150); });
          letRmRun();
          const release = await acquiring;
          await sweeping;

          expect(existsSync(file)).toBe(true);
          expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(true);

          await release();
          expect(existsSync(file)).toBe(false);
        });

        it('still clears the previous incarnation when no boundary intervenes', async () => {
          const agentHome = await makeRoot();
          const file = await writePreviousIncarnationFence(agentHome);

          await clearStalePiSubagentLaunchFence(agentHome);

          expect(existsSync(file)).toBe(false);
        });

        it('leaves a fence this process just published alone', async () => {
          const agentHome = await makeRoot();
          await writePreviousIncarnationFence(agentHome);
          const release = await acquirePiSubagentLaunchFence(agentHome);
          const file = piSubagentLaunchFencePath(agentHome, process.pid);

          await clearStalePiSubagentLaunchFence(agentHome);

          expect(existsSync(file)).toBe(true);
          expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(true);
          await release();
        });
      });

      describe('a fence unlink that hits a transient lock', () => {
        it('rides out a lock that clears', async () => {
          const agentHome = await makeRoot();
          const release = await acquirePiSubagentLaunchFence(agentHome);
          const file = piSubagentLaunchFencePath(agentHome, process.pid);
          fsKnobs.rmFailures = { remaining: 3, code: 'EBUSY' };

          await release();

          expect(existsSync(file)).toBe(false);
          expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(false);
          expect(fsKnobs.rmAttempts).toBeGreaterThan(3);
        });

        it('gives up quietly on a lock that does not, and heals on the next boundary', async () => {
          const agentHome = await makeRoot();
          const release = await acquirePiSubagentLaunchFence(agentHome);
          const file = piSubagentLaunchFencePath(agentHome, process.pid);
          fsKnobs.rmFailures = { remaining: Number.MAX_SAFE_INTEGER, code: 'EBUSY' };

          await expect(release()).resolves.toBeUndefined();
          expect(existsSync(file)).toBe(true);

          fsKnobs.rmFailures = null;
          const next = await acquirePiSubagentLaunchFence(agentHome);
          await next();
          expect(existsSync(file)).toBe(false);
          expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(false);
        });

        it('does not retry a permanent error', async () => {
          const agentHome = await makeRoot();
          const release = await acquirePiSubagentLaunchFence(agentHome);
          fsKnobs.rmFailures = { remaining: Number.MAX_SAFE_INTEGER, code: 'EROFS' };
          fsKnobs.rmAttempts = 0;

          await release();

          expect(fsKnobs.rmAttempts).toBe(1);
        });
      });

      it('takes the file down when the failing acquire was the last holder', async () => {
        const agentHome = await makeRoot();
        const releaseFirst = await acquirePiSubagentLaunchFence(agentHome);
        const file = piSubagentLaunchFencePath(agentHome, process.pid);
        expect(existsSync(file)).toBe(true);

        fsKnobs.failWriteFileOnce = true;
        const second = acquirePiSubagentLaunchFence(agentHome);
        await releaseFirst();
        await expect(second).rejects.toThrow(/EPERM/);
        expect(fsKnobs.failWriteFileOnce).toBe(false);

        expect(existsSync(file)).toBe(false);
        expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(false);
      });

      it('refuses to delete a fence file it did not write', async () => {
        const agentHome = await makeRoot();
        const release = await acquirePiSubagentLaunchFence(agentHome);
        const file = piSubagentLaunchFencePath(agentHome, process.pid);
        await writeFile(file, `${JSON.stringify({
          version: 1,
          hostPid: process.pid,
          hostStartTimeSec: 1,
          leaseId: 'someone-elses-lease',
          createdAt: Date.now(),
        })}\n`);

        await release();

        expect(existsSync(file)).toBe(true);
        await rm(file, { force: true });
      });

      it('leaves no holder behind when the acquire itself fails', async () => {
        const agentHome = await makeRoot();
        const file = piSubagentLaunchFencePath(agentHome, process.pid);
        await mkdir(file, { recursive: true });
        await expect(acquirePiSubagentLaunchFence(agentHome)).rejects.toThrow();
        await rm(file, { recursive: true, force: true });

        const release = await acquirePiSubagentLaunchFence(agentHome);
        await release();
        expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(false);
      });
    });

    describe('two instances updating at once', () => {
      const otherHostPid = process.ppid;

      it('keeps each host to its own file, so neither can clobber the other', async () => {
        const agentHome = await makeRoot();
        const release = await acquirePiSubagentLaunchFence(agentHome);
        await writeFenceFor(agentHome, otherHostPid);

        expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(true);
        expect(isPiSubagentLaunchFenceActive(agentHome, otherHostPid)).toBe(true);
        expect(piSubagentLaunchFencePath(agentHome, process.pid))
          .not.toBe(piSubagentLaunchFencePath(agentHome, otherHostPid));
        await release();
      });

      it('leaves the other instance fenced when this one cancels', async () => {
        const agentHome = await makeRoot();
        const release = await acquirePiSubagentLaunchFence(agentHome);
        await writeFenceFor(agentHome, otherHostPid);

        await release();

        expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(false);
        expect(isPiSubagentLaunchFenceActive(agentHome, otherHostPid)).toBe(true);
      });

      it('collects a run that appeared after an earlier sweep already finished', async () => {
        const agentHome = await makeRoot();
        const root = piSubagentRunRoot(agentHome, 'session-1');

        await expect(stopAllPiSubagentRunsForExit(agentHome, 0, {
          hostPid: process.pid,
          killUnresponsiveRunners: true,
        })).resolves.toBe(true);

        const lateRunId = '123e4567-e89b-42d3-a456-4266141740e7';
        await writeStatus(root, status(lateRunId, {
          state: 'queued',
          runnerInstanceId: `launch-pending-${lateRunId}`,
          runnerPid: undefined,
          updatedAt: Date.now(),
        }));

        await stopAllPiSubagentRunsForExit(agentHome, 0, {
          hostPid: process.pid,
          killUnresponsiveRunners: true,
        });
        await expect(readControls(root, lateRunId)).resolves.toEqual([
          expect.objectContaining({ action: 'stop' }),
        ]);

        const unverifiablePid = 424_424;
        const realKill = process.kill.bind(process);
        const killSpy = vi.spyOn(process, 'kill').mockImplementation(
          ((pid: number, signal?: NodeJS.Signals | number) => {
            if (pid === unverifiablePid && signal === 0) return true;
            return realKill(pid, signal);
          }) as typeof process.kill,
        );
        childProcess.spawnSync.mockImplementation(() => ({
          status: null,
          stdout: '',
          error: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }),
        }));
        try {
          await writeStatus(root, status(lateRunId, {
            state: 'running',
            runnerPid: unverifiablePid,
            runnerScript: '/runs/never-matches.cjs',
            updatedAt: Date.now(),
          }));
          await expect(stopAllPiSubagentRunsForExit(agentHome, 0, {
            hostPid: process.pid,
            killUnresponsiveRunners: true,
          })).resolves.toBe(false);
        } finally {
          killSpy.mockRestore();
        }
      });

      it('sweeps only the fences whose owner is gone', async () => {
        const agentHome = await makeRoot();
        await writeFenceFor(agentHome, 4_194_303);
        await writeFenceFor(agentHome, otherHostPid);

        await clearStalePiSubagentLaunchFence(agentHome);

        await expect(readFile(piSubagentLaunchFencePath(agentHome, 4_194_303), 'utf8'))
          .rejects.toMatchObject({ code: 'ENOENT' });
        expect(isPiSubagentLaunchFenceActive(agentHome, otherHostPid)).toBe(true);
      });

      it('names the fence artifacts the runs root may contain, and nothing else', () => {
        expect(piSubagentLaunchFenceArtifact('.launch-fence.json')).toEqual({ kind: 'published' });
        expect(piSubagentLaunchFenceArtifact('.launch-fence-10596.json')).toEqual({ kind: 'published' });
        expect(piSubagentLaunchFenceArtifact(
          '.launch-fence-10596.json.tmp-10596-89aea6ae-a2c7-4fa4-8856-82503af66389',
        )).toEqual({ kind: 'staging', writerPid: 10596 });
        expect(piSubagentLaunchFenceArtifact(
          '.launch-fence.json.tmp-10596-89aea6ae-a2c7-4fa4-8856-82503af66389',
        )).toEqual({ kind: 'staging', writerPid: 10596 });
        expect(piSubagentLaunchFenceArtifact('123e4567-e89b-42d3-a456-4266141740e0')).toBeNull();
        expect(piSubagentLaunchFenceArtifact('session-1')).toBeNull();
        expect(piSubagentLaunchFenceArtifact('.launch-fence-10596.json.bak')).toBeNull();
        expect(piSubagentLaunchFenceArtifact('.launch-fence-backup.json')).toBeNull();
        expect(piSubagentLaunchFenceArtifact('.launch-fence-.json')).toBeNull();
        expect(piSubagentLaunchFenceArtifact('.launch-fence-10596x.json')).toBeNull();
        expect(piSubagentLaunchFenceArtifact(
          '.launch-fence-backup.json.tmp-10596-89aea6ae-a2c7-4fa4-8856-82503af66389',
        )).toBeNull();
        expect(piSubagentLaunchFenceArtifact('.launch-fence-10596.json.tmp-10596-not-a-uuid')).toBeNull();
        expect(piSubagentLaunchFenceArtifact('status.json.tmp-10596-89aea6ae-a2c7-4fa4-8856-82503af66389')).toBeNull();
      });

      describe('a staging file a crash left between write and rename', () => {
        const stagingUuid = '89aea6ae-a2c7-4fa4-8856-82503af66389';
        const stagingPath = (agentHome: string, writerPid: number, base = `.launch-fence-${writerPid}.json`) => path.join(
          path.dirname(piSubagentLaunchFencePath(agentHome)),
          `${base}.tmp-${writerPid}-${stagingUuid}`,
        );
        const payload = (hostPid: number, hostStartTimeSec?: number) => `${JSON.stringify({
          version: 1,
          hostPid,
          ...(hostStartTimeSec === undefined ? {} : { hostStartTimeSec }),
          leaseId: '5ae20afc-0789-4d90-98dc-9f577e05acef',
          createdAt: 1_789_436_177_945,
        })}\n`;

        it('sweeps it once its writer is gone, whether complete or half-written', async () => {
          const agentHome = await makeRoot();
          await mkdir(path.dirname(piSubagentLaunchFencePath(agentHome)), { recursive: true });
          const complete = stagingPath(agentHome, 4_194_303);
          const halfWritten = stagingPath(agentHome, 4_194_303, '.launch-fence.json');
          await writeFile(complete, payload(4_194_303, 1_789_385_816));
          await writeFile(halfWritten, '{"version":1,"hostPid":4194');
          const recycled = stagingPath(agentHome, process.pid);
          await writeFile(recycled, payload(process.pid, 1));

          await clearStalePiSubagentLaunchFence(agentHome);

          for (const file of [complete, halfWritten, recycled]) {
            await expect(readFile(file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
          }
        });

        it('leaves it alone while its writer is still alive', async () => {
          const agentHome = await makeRoot();
          await mkdir(path.dirname(piSubagentLaunchFencePath(agentHome)), { recursive: true });
          const complete = stagingPath(agentHome, process.pid);
          await writeFile(complete, payload(process.pid));
          const halfWritten = stagingPath(agentHome, process.pid, '.launch-fence.json');
          await writeFile(halfWritten, '{"version":1,"hostPid":');

          await clearStalePiSubagentLaunchFence(agentHome);

          await expect(readFile(complete, 'utf8')).resolves.toContain('"version":1');
          await expect(readFile(halfWritten, 'utf8')).resolves.toBe('{"version":1,"hostPid":');
          expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(false);
        });
      });

      it('ignores and sweeps a fence its pid inherited from a previous life', async () => {
        const agentHome = await makeRoot();
        await mkdir(path.dirname(piSubagentLaunchFencePath(agentHome)), { recursive: true });
        await writeFile(
          piSubagentLaunchFencePath(agentHome),
          `${JSON.stringify({
            version: 1,
            hostPid: process.pid,
            hostStartTimeSec: 1,
            createdAt: Date.now(),
          })}\n`,
        );

        expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(false);
        await clearStalePiSubagentLaunchFence(agentHome);
        await expect(readFile(piSubagentLaunchFencePath(agentHome), 'utf8'))
          .rejects.toMatchObject({ code: 'ENOENT' });
      });

      it('still blocks on its own fence when the start time matches', async () => {
        const agentHome = await makeRoot();
        const release = await acquirePiSubagentLaunchFence(agentHome);
        expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(true);
        await clearStalePiSubagentLaunchFence(agentHome);
        expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(true);
        await release();
      });

      it('keeps pid-only behaviour for a fence with no recorded start time', async () => {
        const agentHome = await makeRoot();
        await writeFenceFor(agentHome, process.pid);
        expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(true);
        await clearStalePiSubagentLaunchFence(agentHome);
        expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(true);
      });

      it('still honours a fence written under the pre-per-host name', async () => {
        const agentHome = await makeRoot();
        const legacy = path.join(
          path.dirname(piSubagentLaunchFencePath(agentHome)),
          '.launch-fence.json',
        );
        await mkdir(path.dirname(legacy), { recursive: true });
        await writeFile(
          legacy,
          `${JSON.stringify({ version: 1, hostPid: process.pid, createdAt: Date.now() })}\n`,
        );

        expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(true);
        await writeFile(
          legacy,
          `${JSON.stringify({ version: 1, hostPid: 4_194_303, createdAt: Date.now() })}\n`,
        );
        await clearStalePiSubagentLaunchFence(agentHome);
        await expect(readFile(legacy, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      });
    });

    it('blocks launches for as long as the quit sweep holds it, and no longer', async () => {
      const agentHome = await makeRoot();
      const release = await acquirePiSubagentLaunchFence(agentHome);
      expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(true);

      const root = piSubagentRunRoot(agentHome, 'session-1');
      await writeStatus(root, status(runId, { state: 'completed' }));
      await expect(resumePiSubagentRun(root, 'tool-1', 'continue', {
        launchRunner: noopRunnerLaunch,
        env: {},
        runtimeOwnerId: 'owner-a',
        permissionSnapshot: { mode: 'ask', readOnlyRoots: [] },
      })).rejects.toThrow(/restarting for an update/i);

      await release();
      expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(false);
    });

    it('raises, releases, and cleans up after a departed owner', async () => {
      const agentHome = await makeRoot();
      const release = await acquirePiSubagentLaunchFence(agentHome);
      expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(true);
      await release();
      await release();
      expect(isPiSubagentLaunchFenceActive(agentHome, process.pid)).toBe(false);

      const staleHome = await fenceHome(4_194_303);
      await clearStalePiSubagentLaunchFence(staleHome);
      await expect(readFile(piSubagentLaunchFencePath(staleHome), 'utf8'))
        .rejects.toMatchObject({ code: 'ENOENT' });
      const liveHome = await fenceHome(process.pid);
      await clearStalePiSubagentLaunchFence(liveHome);
      await expect(readFile(piSubagentLaunchFencePath(liveHome), 'utf8')).resolves.toContain('"version":1');
    });
  });

  it('hot-syncs permission snapshots into every active durable run', async () => {
    const root = await makeRoot();
    const activeId = '123e4567-e89b-42d3-a456-426614174006';
    const terminalId = '123e4567-e89b-42d3-a456-426614174007';
    await writeStatus(root, status(activeId));
    await writeStatus(root, status(terminalId, { state: 'completed' }));
    await expect(syncPiSubagentPermissions(root, {
      mode: 'auto',
      readOnlyRoots: ['/ref'],
      writableRoots: ['/out'],
    })).resolves.toBe(1);
    await expect(readFile(path.join(root, activeId, 'permission.json'), 'utf8')).resolves.toBe(
      '{"mode":"auto","readOnlyRoots":["/ref"],"writableRoots":["/out"]}\n',
    );
    await expect(readFile(path.join(root, terminalId, 'permission.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rechecks the directory writer before publishing a subagent permission file', async () => {
    const root = await makeRoot();
    const run = '123e4567-e89b-42d3-a456-426614174014';
    await writeStatus(root, status(run, { runtimeOwnerId: 'owner' }));
    const directory = path.join(root, run);
    const file = path.join(directory, 'permission.json');
    await writeFile(file, 'original');
    const assertCurrent = () => {
      if (readdirSync(directory).some(name => name.startsWith('permission.json.tmp-'))) throw Error('writer retired');
    };
    await expect(syncPiSubagentPermissions(root, { readOnlyRoots: ['/retired'] }, 'owner', assertCurrent))
      .rejects.toThrow('writer retired');
    expect(await readFile(file, 'utf8')).toBe('original');
    expect((await readdir(directory)).filter(name => name.startsWith('permission.json.tmp-'))).toEqual([]);
  });

  it('hot-syncs permissions only into active runs owned by the current runtime', async () => {
    const root = await makeRoot();
    const ownedId = '123e4567-e89b-42d3-a456-426614174014';
    const foreignId = '123e4567-e89b-42d3-a456-426614174015';
    const legacyId = '123e4567-e89b-42d3-a456-426614174016';
    await writeStatus(root, status(ownedId, { runtimeOwnerId: 'owner-a' }));
    await writeStatus(root, status(foreignId, { runtimeOwnerId: 'owner-b' }));
    await writeStatus(root, status(legacyId, { runtimeOwnerId: undefined }));

    await expect(syncPiSubagentPermissions(
      root,
      { mode: 'bypassPermissions', readOnlyRoots: ['/ref'], writableRoots: ['/out'] },
      'owner-a',
    )).resolves.toBe(1);
    await expect(readFile(path.join(root, ownedId, 'permission.json'), 'utf8'))
      .resolves.toBe(
        '{"mode":"bypassPermissions","readOnlyRoots":["/ref"],"writableRoots":["/out"]}\n',
      );
    await expect(readFile(path.join(root, foreignId, 'permission.json'), 'utf8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(path.join(root, legacyId, 'permission.json'), 'utf8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('writes controls only into active runs owned by the current runtime', async () => {
    const root = await makeRoot();
    const ownedId = '123e4567-e89b-42d3-a456-426614174017';
    const foreignId = '123e4567-e89b-42d3-a456-426614174018';
    const legacyId = '123e4567-e89b-42d3-a456-426614174019';
    await writeStatus(root, status(ownedId, { runtimeOwnerId: 'owner-a' }));
    await writeStatus(root, status(foreignId, { runtimeOwnerId: 'owner-b' }));
    await writeStatus(root, status(legacyId, { runtimeOwnerId: undefined }));

    await expect(controlPiSubagentRuns(root, 'tool-1', 'stop', {
      runtimeOwnerId: 'owner-a',
    })).resolves.toBe(0);
    await expect(readControls(root, ownedId)).resolves.toEqual([
      expect.objectContaining({ action: 'stop' }),
    ]);
    await expect(readdir(path.join(root, foreignId, 'controls')))
      .rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readdir(path.join(root, legacyId, 'controls')))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  describe('mailbox write gate', () => {
    const gateRunId = '123e4567-e89b-42d3-a456-426614174090';

    async function runAwaitingApproval(root: string): Promise<void> {
      await writeStatus(root, status(gateRunId, {
        tasks: [{
          childId: `${gateRunId}-1`,
          sessionId: `${gateRunId}-1`,
          agent: 'worker',
          status: 'running',
          pendingApproval: { id: 'approval-gate', method: 'confirm', title: 'cindy:permission' },
        }],
      }));
    }

    it('does not write the answer when the gate has closed by write time', async () => {
      const root = await makeRoot();
      await runAwaitingApproval(root);
      const gate = vi.fn(() => false);

      await expect(controlPiSubagentRuns(root, 'tool-1', 'approval', {
        childId: `${gateRunId}-1`,
        approvalId: 'approval-gate',
        confirmed: true,
        beforeMailboxWrite: gate,
      })).resolves.toBe(0);

      expect(gate).toHaveBeenCalled();
      await expect(readdir(path.join(root, gateRunId, 'controls')))
        .rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('is consulted per matched run, after discovery, not once up front', async () => {
      const root = await makeRoot();
      await runAwaitingApproval(root);
      const gate = vi.fn(() => true);

      await expect(controlPiSubagentRuns(root, 'no-such-task', 'approval', {
        approvalId: 'approval-gate',
        confirmed: true,
        beforeMailboxWrite: gate,
      })).resolves.toBe(0);

      expect(gate).not.toHaveBeenCalled();
    });

    it('writes exactly as before when the gate stays open', async () => {
      const root = await makeRoot();
      await runAwaitingApproval(root);
      const settled: string[] = [];

      await controlPiSubagentRuns(root, 'tool-1', 'approval', {
        childId: `${gateRunId}-1`,
        approvalId: 'approval-gate',
        confirmed: true,
        beforeMailboxWrite: () => true,
        onMailboxWritesSettled: () => settled.push('writes'),
      });

      await expect(readControls(root, gateRunId)).resolves.toEqual([
        expect.objectContaining({ action: 'approval', confirmed: true }),
      ]);
      expect(settled).toEqual(['writes']);
    });

    it('leaves other actions untouched when no gate is supplied', async () => {
      const root = await makeRoot();
      await writeStatus(root, status(gateRunId));

      await controlPiSubagentRuns(root, 'tool-1', 'stop');

      await expect(readControls(root, gateRunId)).resolves.toEqual([
        expect.objectContaining({ action: 'stop' }),
      ]);
    });
  });

  it('leaves corrupt run directories untouched instead of guessing their lifecycle', async () => {
    const root = await makeRoot();
    const corruptId = '123e4567-e89b-42d3-a456-426614174008';
    await mkdir(path.join(root, corruptId), { recursive: true });
    await writeFile(path.join(root, corruptId, 'status.json'), '{broken');

    await expect(syncPiSubagentPermissions(root, { mode: 'ask', readOnlyRoots: [] })).resolves.toBe(0);
    await expect(readFile(path.join(root, corruptId, 'permission.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('writes control inside the discovered run directory without treating taskId as a path', async () => {
    const root = await makeRoot();
    const runId = '123e4567-e89b-42d3-a456-426614174001';
    const traversalLookingTaskId = '../../../../tmp/not-a-path';
    await writeStatus(root, status(runId, { taskId: traversalLookingTaskId }));

    await expect(controlPiSubagentRuns(root, traversalLookingTaskId, 'stop')).resolves.toBe(0);
    const [control] = await readControls(root, runId);
    expect(control).toMatchObject({ action: 'stop' });
    expect(control?.seq).toEqual(expect.any(Number));
    await expect(readFile(path.join(root, 'control.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not write controls for terminal or unknown tasks', async () => {
    const root = await makeRoot();
    const runId = '123e4567-e89b-42d3-a456-426614174002';
    await writeStatus(root, status(runId, { state: 'completed' }));

    await expect(controlPiSubagentRuns(root, 'tool-1', 'stop')).resolves.toBe(0);
    await expect(controlPiSubagentRuns(root, 'missing', 'stop')).resolves.toBe(0);
    await expect(readdir(path.join(root, runId, 'controls'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not report success for an unknown or already-ended child target', async () => {
    const root = await makeRoot();
    const runId = '123e4567-e89b-42d3-a456-426614174012';
    const running = status(runId, {
      tasks: [
        {
          childId: `${runId}-done`,
          sessionId: `${runId}-done`,
          agent: 'scout',
          status: 'completed',
        },
        {
          childId: `${runId}-active`,
          sessionId: `${runId}-active`,
          agent: 'reviewer',
          status: 'running',
        },
      ],
    });
    await writeStatus(root, running);

    await expect(controlPiSubagentRuns(root, runId, 'steer', {
      childId: `${runId}-done`,
      message: 'too late',
    })).resolves.toBe(0);
    await expect(controlPiSubagentRuns(root, runId, 'stop', {
      childId: 'missing-child',
    })).resolves.toBe(0);
    await expect(controlPiSubagentRuns(root, runId, 'steer', {
      childId: `${runId}-active`,
      message: 'valid direction',
    })).resolves.toBe(0);
    const controls = await readControls(root, runId);
    expect(controls).toEqual([
      expect.objectContaining({
        action: 'steer',
        childId: `${runId}-active`,
        message: 'valid direction',
      }),
    ]);
  });

  it('pages normalized transcript entries from a UUID-contained run', async () => {
    const root = await makeRoot();
    const runId = '123e4567-e89b-42d3-a456-426614174004';
    await writeStatus(root, status(runId));
    const transcript = [
      { type: 'cindy.subagent.child_event', at: 100, childId: 'child-1', event: {
        type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'first answer' }] },
      } },
      { type: 'cindy.subagent.child_event', at: 110, childId: 'child-1', event: {
        type: 'tool_execution_start', toolName: 'read', args: { path: '/tmp/a' },
      } },
      { type: 'cindy.subagent.control', at: 120, control: { action: 'steer', message: 'check b too' } },
    ].map((entry) => JSON.stringify(entry)).join('\n') + '\n';
    await writeFile(path.join(root, runId, 'transcript.jsonl'), transcript);

    const first = await readPiSubagentTranscriptPage(root, runId, { limit: 2 });
    expect(first).toMatchObject({
      supported: true,
      entries: [
        expect.objectContaining({ role: 'subagent', content: 'first answer', occurredAt: 100 }),
        expect.objectContaining({ role: 'tool', toolName: 'read', occurredAt: 110 }),
      ],
    });
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await readPiSubagentTranscriptPage(root, runId, { cursor: first.nextCursor });
    expect(second).toEqual({
      supported: true,
      entries: [expect.objectContaining({
        role: 'parent',
        content: 'check b too',
        controlAction: 'steer',
      })],
      tailCursor: expect.any(String),
    });
    await expect(readPiSubagentTranscriptPage(root, '../escape')).resolves.toEqual({
      supported: false,
      entries: [],
    });
  });

  it('preserves ambiguous identical instructions and failed controls across pages', async () => {
    const root = await makeRoot();
    const runId = '123e4567-e89b-42d3-a456-426614174004';
    await writeStatus(root, status(runId));
    const transcript = [
      { type: 'cindy.subagent.control', at: 100, control: { action: 'steer', childId: 'child-1', message: 'check again' } },
      { type: 'cindy.subagent.child_event', at: 101, childId: 'child-1', event: {
        type: 'response', command: 'steer', success: false, error: 'not delivered',
      } },
      { type: 'cindy.subagent.child_event', at: 102, childId: 'child-1', event: {
        type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: 'check again' }] },
      } },
    ].map((record) => JSON.stringify(record)).join('\n') + '\n';
    await writeFile(path.join(root, runId, 'transcript.jsonl'), transcript);

    const entries = [];
    let cursor: string | undefined;
    do {
      const page = await readPiSubagentTranscriptPage(root, runId, { cursor, limit: 1 });
      entries.push(...page.entries);
      cursor = page.nextCursor;
    } while (cursor);
    expect(entries.map((item) => [item.role, item.content])).toEqual([
      ['parent', 'check again'], ['system', 'not delivered'], ['parent', 'check again'],
    ]);
  });

  it('normalizes tool frames into paired card data instead of raw event JSON', async () => {
    const root = await makeRoot();
    const runId = '123e4567-e89b-42d3-a456-426614174020';
    await writeStatus(root, status(runId));
    const transcript = [
      { type: 'cindy.subagent.child_event', at: 100, childId: 'child-1', event: {
        type: 'tool_execution_start',
        toolCallId: 'call-1',
        toolName: 'read',
        args: { file_path: '/tmp/a.ts', limit: 20 },
      } },
      { type: 'cindy.subagent.child_event', at: 110, childId: 'child-1', event: {
        type: 'tool_execution_end',
        toolCallId: 'call-1',
        isError: false,
        result: { content: [{ type: 'text', text: 'file body' }] },
      } },
      { type: 'cindy.subagent.child_event', at: 120, childId: 'child-1', event: {
        type: 'tool_execution_start', toolCallId: 'call-2', toolName: 'bash', args: { command: 'pnpm test' },
      } },
      { type: 'cindy.subagent.child_event', at: 130, childId: 'child-1', event: {
        type: 'tool_execution_end', toolCallId: 'call-2', isError: true, result: { content: [] },
      } },
    ].map((entry) => JSON.stringify(entry)).join('\n') + '\n';
    await writeFile(path.join(root, runId, 'transcript.jsonl'), transcript);

    const page = await readPiSubagentTranscriptPage(root, runId, { limit: 200 });
    expect(page.entries).toEqual([
      expect.objectContaining({
        role: 'tool',
        toolPhase: 'start',
        toolCallId: 'call-1',
        toolName: 'read',
        content: 'read(/tmp/a.ts)',
        toolInputJson: '{"file_path":"/tmp/a.ts","limit":20}',
      }),
      expect.objectContaining({
        role: 'tool',
        toolPhase: 'end',
        toolCallId: 'call-1',
        content: 'file body',
        isError: false,
      }),
      expect.objectContaining({
        role: 'tool',
        toolPhase: 'start',
        toolCallId: 'call-2',
        content: 'bash(pnpm test)',
      }),
      expect.objectContaining({
        role: 'tool',
        toolPhase: 'end',
        toolCallId: 'call-2',
        content: '',
        isError: true,
      }),
    ]);
    for (const entry of page.entries) {
      expect(entry.content).not.toContain('tool_execution');
    }
  });

  it('records a message-less control as a readable system line without a text prefix', async () => {
    const root = await makeRoot();
    const runId = '123e4567-e89b-42d3-a456-426614174021';
    await writeStatus(root, status(runId));
    const transcript = [
      { type: 'cindy.subagent.control', at: 100, control: { action: 'stop' } },
      { type: 'cindy.subagent.control', at: 110, control: { action: 'follow_up', message: 'also run tests' } },
      { type: 'cindy.subagent.stdout', at: 120, childId: 'child-1', line: 'raw runner noise' },
    ].map((entry) => JSON.stringify(entry)).join('\n') + '\n';
    await writeFile(path.join(root, runId, 'transcript.jsonl'), transcript);

    const page = await readPiSubagentTranscriptPage(root, runId, { limit: 200 });
    expect(page.entries).toEqual([
      expect.objectContaining({ role: 'system', controlAction: 'stop' }),
      expect.objectContaining({
        role: 'parent',
        controlAction: 'follow_up',
        content: 'also run tests',
      }),
      expect.objectContaining({ role: 'system', content: 'raw runner noise' }),
    ]);
    expect(page.entries[0]?.content).not.toContain('[stop]');
    expect(page.entries[1]?.content).not.toContain('[follow_up]');
  });

  it('tags the system lines it writes itself, and only those', async () => {
    const root = await makeRoot();
    const runId = '123e4567-e89b-42d3-a456-4266141740c0';
    await writeStatus(root, status(runId));
    const transcript = [
      { type: 'cindy.subagent.control', at: 100, control: { action: 'stop' } },
      { type: 'cindy.subagent.control', at: 105, control: { action: 'approval' } },
      { type: 'cindy.subagent.transcript_truncated', at: 110 },
      { type: 'cindy.subagent.child_event', at: 120, event: { type: 'agent_end' } },
      { type: 'cindy.subagent.child_event', at: 130, event: { type: 'response', success: false } },
      { type: 'cindy.subagent.child_event', at: 140, event: {
        type: 'response', success: false, error: 'pi said no',
      } },
      { type: 'cindy.subagent.stdout', at: 150, line: 'raw runner noise' },
    ].map((entry) => JSON.stringify(entry)).join('\n') + '\n';
    await writeFile(path.join(root, runId, 'transcript.jsonl'), transcript);

    const page = await readPiSubagentTranscriptPage(root, runId, { limit: 200 });
    expect(page.entries.map((entry) => entry.systemEvent?.kind)).toEqual([
      'stop-requested',
      'control-requested',
      'transcript-truncated',
      'turn-ended',
      'command-refused',
      undefined,
      undefined,
    ]);
    for (const entry of page.entries) {
      expect(entry.content.trim().length).toBeGreaterThan(0);
    }
    expect(page.entries[0]?.content).toBe('A stop was requested from the parent task.');
    expect(page.entries[5]?.content).toBe('pi said no');
  });

  it('resumes a tail read from the EOF cursor and returns only appended entries', async () => {
    const root = await makeRoot();
    const runId = '123e4567-e89b-42d3-a456-426614174022';
    await writeStatus(root, status(runId));
    const transcriptPath = path.join(root, runId, 'transcript.jsonl');
    const line = (at: number, text: string): string => `${JSON.stringify({
      type: 'cindy.subagent.child_event',
      at,
      childId: 'child-1',
      event: { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } },
    })}\n`;
    await writeFile(transcriptPath, line(100, 'first answer'));

    const first = await readPiSubagentTranscriptPage(root, runId, { limit: 200 });
    expect(first.entries).toHaveLength(1);
    expect(first.nextCursor).toBeUndefined();
    expect(first.tailCursor).toEqual(expect.any(String));

    const empty = await readPiSubagentTranscriptPage(root, runId, { cursor: first.tailCursor });
    expect(empty.entries).toEqual([]);
    expect(empty.tailCursor).toBe(first.tailCursor);

    await appendFile(transcriptPath, line(200, 'second answer'));
    const tail = await readPiSubagentTranscriptPage(root, runId, { cursor: first.tailCursor });
    expect(tail.entries).toEqual([
      expect.objectContaining({ role: 'subagent', content: 'second answer', occurredAt: 200 }),
    ]);
    expect(tail.tailCursor).not.toBe(first.tailCursor);
  });

  it('reads a resumed task as one conversation across its generations', async () => {
    const root = await makeRoot();
    const first = '123e4567-e89b-42d3-a456-426614174060';
    const second = '123e4567-e89b-42d3-a456-426614174061';
    await writeStatus(root, status(first, { state: 'completed' }));
    await writeStatus(root, status(second));
    const line = (at: number, text: string): string => `${JSON.stringify({
      type: 'cindy.subagent.child_event',
      at,
      childId: 'child-1',
      event: { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } },
    })}\n`;
    await writeFile(path.join(root, first, 'transcript.jsonl'), line(100, 'gen one') + line(110, 'gen one tail'));
    await writeFile(path.join(root, second, 'transcript.jsonl'), line(200, 'gen two'));

    const page = await readPiSubagentTranscriptPage(root, [first, second], { limit: 200 });
    expect(page.entries.map((entry) => entry.content)).toEqual(['gen one', 'gen one tail', 'gen two']);
    expect(page.nextCursor).toBeUndefined();
    expect(page.entries[0]!.id.startsWith(`${first}:`)).toBe(true);
    expect(page.entries[2]!.id.startsWith(`${second}:`)).toBe(true);

    const idle = await readPiSubagentTranscriptPage(root, [first, second], { cursor: page.tailCursor });
    expect(idle.entries).toEqual([]);
    await appendFile(path.join(root, second, 'transcript.jsonl'), line(210, 'gen two more'));
    const tail = await readPiSubagentTranscriptPage(root, [first, second], { cursor: page.tailCursor });
    expect(tail.entries.map((entry) => entry.content)).toEqual(['gen two more']);
  });

  it('pages across a generation boundary and honours a cursor from an older generation', async () => {
    const root = await makeRoot();
    const first = '123e4567-e89b-42d3-a456-426614174062';
    const second = '123e4567-e89b-42d3-a456-426614174063';
    await writeStatus(root, status(first, { state: 'completed' }));
    await writeStatus(root, status(second));
    const line = (at: number, text: string): string => `${JSON.stringify({
      type: 'cindy.subagent.child_event',
      at,
      childId: 'child-1',
      event: { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } },
    })}\n`;
    await writeFile(path.join(root, first, 'transcript.jsonl'), line(100, 'a') + line(110, 'b'));
    await writeFile(path.join(root, second, 'transcript.jsonl'), line(200, 'c') + line(210, 'd'));

    const collected: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const response = await readPiSubagentTranscriptPage(root, [first, second], { cursor, limit: 1 });
      collected.push(...response.entries.map((entry) => entry.content));
      cursor = response.nextCursor;
      if (!cursor) break;
    }
    expect(collected).toEqual(['a', 'b', 'c', 'd']);

    const mid = await readPiSubagentTranscriptPage(root, [first, second], { limit: 1 });
    const resumed = await readPiSubagentTranscriptPage(root, [first, second], { cursor: mid.nextCursor });
    expect(resumed.entries.map((entry) => entry.content)).toEqual(['b', 'c', 'd']);
  });

  it('marks a generation it cannot read instead of losing the ones it can', async () => {
    const root = await makeRoot();
    const first = '123e4567-e89b-42d3-a456-426614174064';
    const second = '123e4567-e89b-42d3-a456-426614174065';
    await writeStatus(root, status(first, { state: 'completed' }));
    await writeStatus(root, status(second));
    await writeFile(path.join(root, second, 'transcript.jsonl'), `${JSON.stringify({
      type: 'cindy.subagent.child_event',
      at: 200,
      childId: 'child-1',
      event: { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'gen two' }] } },
    })}\n`);

    const page = await readPiSubagentTranscriptPage(root, [first, second], { limit: 200 });
    expect(page.entries).toEqual([
      expect.objectContaining({ role: 'system', systemEvent: { kind: 'generation-unreadable' } }),
      expect.objectContaining({ content: 'gen two' }),
    ]);
    await expect(readPiSubagentTranscriptPage(root, [first], { limit: 200 })).resolves.toEqual({
      supported: false,
      entries: [],
    });
  });

  describe('paging past a generation that cannot be read', () => {
    const line = (at: number, text: string): string => `${JSON.stringify({
      type: 'cindy.subagent.child_event',
      at,
      childId: 'child-1',
      event: { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } },
    })}\n`;

    async function pageThrough(
      root: string,
      generations: readonly string[],
    ): Promise<{ contents: string[]; pages: number }> {
      const contents: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      for (; pages < 20; pages += 1) {
        const page = await readPiSubagentTranscriptPage(root, generations, { cursor, limit: 1 });
        contents.push(...page.entries.map((entry) => entry.content));
        cursor = page.nextCursor;
        if (!cursor) break;
      }
      return { contents, pages };
    }

    it('advances past the placeholder instead of repeating it', async () => {
      const root = await makeRoot();
      const missing = '123e4567-e89b-42d3-a456-426614174070';
      const later = '123e4567-e89b-42d3-a456-426614174071';
      await writeStatus(root, status(missing, { state: 'completed' }));
      await writeStatus(root, status(later));
      await writeFile(path.join(root, later, 'transcript.jsonl'), line(200, 'after the gap'));

      const { contents } = await pageThrough(root, [missing, later]);

      expect(contents).toEqual([
        'An earlier part of this conversation could not be read.',
        'after the gap',
      ]);
    });

    it('walks a run of unreadable generations one at a time', async () => {
      const root = await makeRoot();
      const first = '123e4567-e89b-42d3-a456-426614174072';
      const second = '123e4567-e89b-42d3-a456-426614174073';
      const later = '123e4567-e89b-42d3-a456-426614174074';
      await writeStatus(root, status(first, { state: 'completed' }));
      await writeStatus(root, status(second, { state: 'completed' }));
      await writeStatus(root, status(later));
      await writeFile(path.join(root, later, 'transcript.jsonl'), line(300, 'the survivor'));

      const { contents } = await pageThrough(root, [first, second, later]);

      expect(contents).toEqual([
        'An earlier part of this conversation could not be read.',
        'An earlier part of this conversation could not be read.',
        'the survivor',
      ]);
    });

    it('ends the transcript when the newest generation is the unreadable one', async () => {
      const root = await makeRoot();
      const readable = '123e4567-e89b-42d3-a456-426614174075';
      const missing = '123e4567-e89b-42d3-a456-426614174076';
      await writeStatus(root, status(readable, { state: 'completed' }));
      await writeStatus(root, status(missing));
      await writeFile(path.join(root, readable, 'transcript.jsonl'), line(100, 'the only reply'));

      const { contents } = await pageThrough(root, [readable, missing]);

      expect(contents).toEqual([
        'the only reply',
        'An earlier part of this conversation could not be read.',
      ]);
      const last = await readPiSubagentTranscriptPage(root, [readable, missing], { limit: 200 });
      expect(last.nextCursor).toBeUndefined();
    });
  });

  it('keeps skipping unparsable and unknown transcript lines', async () => {
    const root = await makeRoot();
    const runId = '123e4567-e89b-42d3-a456-426614174023';
    await writeStatus(root, status(runId));
    const transcript = [
      '{not json',
      JSON.stringify({ type: 'cindy.subagent.unknown_kind', at: 100 }),
      JSON.stringify({ type: 'cindy.subagent.child_event', at: 110, event: { type: 'thinking_delta' } }),
      JSON.stringify({ type: 'cindy.subagent.child_event', at: 120, event: {
        type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '   ' }] },
      } }),
      JSON.stringify({ type: 'cindy.subagent.child_event', at: 130, event: { type: 'agent_end' } }),
    ].join('\n') + '\n';
    await writeFile(path.join(root, runId, 'transcript.jsonl'), transcript);

    const page = await readPiSubagentTranscriptPage(root, runId, { limit: 200 });
    expect(page.entries).toEqual([
      expect.objectContaining({ role: 'system', content: 'Subagent turn ended.' }),
    ]);
  });

  it('requires a message and preserves concurrent control requests without overwriting', async () => {
    const root = await makeRoot();
    const runId = '123e4567-e89b-42d3-a456-426614174003';
    await writeStatus(root, status(runId));

    await expect(controlPiSubagentRuns(root, 'tool-1', 'steer')).rejects.toThrow(/non-empty message/);
    await expect(Promise.all([
      controlPiSubagentRuns(root, 'tool-1', 'steer', { message: 'change direction' }),
      controlPiSubagentRuns(root, runId, 'follow_up', { message: 'also run tests' }),
    ])).resolves.toEqual([0, 0]);
    const controls = await readControls(root, runId);
    expect(controls).toHaveLength(2);
    expect(controls).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'steer', message: 'change direction' }),
      expect.objectContaining({ action: 'follow_up', message: 'also run tests' }),
    ]));
    expect(new Set(controls.map((control) => control.requestId)).size).toBe(2);
  });

  it('refuses a control mailbox redirected through a symlink', async () => {
    const root = await makeRoot();
    const runId = '123e4567-e89b-42d3-a456-426614174014';
    const outside = await makeRoot();
    await writeStatus(root, status(runId));
    await symlink(
      outside,
      path.join(root, runId, 'controls'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    await expect(controlPiSubagentRuns(root, runId, 'stop')).rejects.toThrow(/control directory is unavailable/);
    await expect(readdir(outside)).resolves.toEqual([]);
  });

  it('parses valid usageSegments on status.json while dropping malformed entries', async () => {
    const root = await makeRoot();
    const runId = '123e4567-e89b-42d3-a456-426614174019';
    const rawStatus = {
      ...status(runId),
      usageSegments: [
        { id: 'c1:1', model: 'claude-haiku-4-5', input: 100, output: 40, cacheRead: 200, cacheWrite: 10, cost: 0.01 },
        { id: '', input: 50 },
        'bad-entry',
      ],
      tasks: [{
        ...status(runId).tasks[0]!,
        usageSegments: [
          { id: 'c1:1', model: 'claude-haiku-4-5', input: 100, output: 40, cacheRead: 200, cacheWrite: 10, cost: 0.01 },
        ],
      }],
    };
    await writeStatus(root, rawStatus as unknown as ReturnType<typeof status>);
    const scanned = [];
    for await (const entry of scanPiSubagentRuns(root)) scanned.push(entry);
    expect(scanned).toHaveLength(1);
    expect(scanned[0]?.usageSegments).toEqual([
      { id: 'c1:1', model: 'claude-haiku-4-5', input: 100, output: 40, cacheRead: 200, cacheWrite: 10, cost: 0.01 },
    ]);
    expect(scanned[0]?.tasks[0]?.usageSegments).toEqual([
      { id: 'c1:1', model: 'claude-haiku-4-5', input: 100, output: 40, cacheRead: 200, cacheWrite: 10, cost: 0.01 },
    ]);
  });

  it('reads status.json cleanly when an atomic publish grows it between lstat and open', async () => {
    const root = await makeRoot();
    const runId = '123e4567-e89b-42d3-a456-426614174015';
    const statusPath = path.join(root, runId, 'status.json');
    await writeStatus(root, status(runId, { toolUses: 0 }));

    let swapped = false;
    fsKnobs.onOpen = async (file) => {
      if (swapped || file !== statusPath) return;
      swapped = true;
      const tmp = `${statusPath}.tmp-grow`;
      await writeFile(tmp, `${JSON.stringify(status(runId, {
        toolUses: 1,
        stopRequested: true,
        description: 'runner published a larger status snapshot during concurrent read',
      }))}\n`);
      await rename(tmp, statusPath);
    };

    const runs = await listPiSubagentRuns(root);
    expect(swapped).toBe(true);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ runId, toolUses: 1, stopRequested: true });
  });

  it('rides out transient Windows sharing conflicts while waiting for a control receipt', async () => {
    const root = await makeRoot();
    const runId = '123e4567-e89b-42d3-a456-426614174016';
    const statusPath = path.join(root, runId, 'status.json');
    await writeStatus(root, status(runId, { runnerPid: process.pid, updatedAt: Date.now() }));

    let statusBusyLeft = 0;
    let receiptBusyLeft = 0;
    let receiptPath = '';
    let requestId = '';
    fsKnobs.onOpen = async (file) => {
      if (file === statusPath && statusBusyLeft > 0) {
        statusBusyLeft -= 1;
        if (statusBusyLeft === 0 && receiptPath) {
          await mkdir(path.dirname(receiptPath), { recursive: true });
          await writeFile(receiptPath, `${JSON.stringify({ version: 1, requestId, accepted: true })}\n`);
        }
        throw Object.assign(new Error('EBUSY: simulated sharing conflict on status.json'), { code: 'EBUSY' });
      }
      if (receiptPath && file === receiptPath && receiptBusyLeft > 0) {
        receiptBusyLeft -= 1;
        throw Object.assign(new Error('EPERM: simulated sharing conflict on receipt'), { code: 'EPERM' });
      }
    };

    const delivered = await controlPiSubagentRuns(root, runId, 'stop', {
      onMailboxWritesSettled: () => {
        statusBusyLeft = 1;
        receiptBusyLeft = 1;
        const controlsDir = path.join(root, runId, 'controls');
        const [controlFile] = readdirSync(controlsDir).filter((file) => file.endsWith('.json'));
        const control = JSON.parse(readFileSync(path.join(controlsDir, controlFile!), 'utf8')) as { requestId: string };
        requestId = control.requestId;
        receiptPath = path.join(root, runId, 'control-receipts', `${requestId}.json`);
      },
    });
    expect(statusBusyLeft).toBe(0);
    expect(receiptBusyLeft).toBe(0);
    expect(delivered).toBe(1);
  });

  it('honors a control receipt written right before the runner records a terminal status', async () => {
    const root = await makeRoot();
    const runId = '123e4567-e89b-42d3-a456-426614174017';
    const statusPath = path.join(root, runId, 'status.json');
    await writeStatus(root, status(runId, { runnerPid: process.pid, updatedAt: Date.now() }));

    let waitingForReceipt = false;
    let transitioned = false;
    fsKnobs.onOpen = async (file) => {
      if (!waitingForReceipt || transitioned || file !== statusPath) return;
      transitioned = true;
      const [control] = await readControls(root, runId);
      const requestId = String(control!.requestId);
      const receiptsDir = path.join(root, runId, 'control-receipts');
      await mkdir(receiptsDir, { recursive: true });
      await writeFile(
        path.join(receiptsDir, `${requestId}.json`),
        `${JSON.stringify({ version: 1, requestId, accepted: true })}\n`,
      );
      await writeStatus(root, status(runId, {
        runnerPid: process.pid,
        state: 'stopped',
        stopRequested: true,
        updatedAt: Date.now(),
      }));
    };

    const delivered = await controlPiSubagentRuns(root, runId, 'stop', {
      onMailboxWritesSettled: () => { waitingForReceipt = true; },
    });
    expect(transitioned).toBe(true);
    expect(delivered).toBe(1);
  });

  it('honors a control receipt when the runner already exited before the post-write liveness check', async () => {
    const root = await makeRoot();
    const runId = '123e4567-e89b-42d3-a456-426614174018';
    const runnerPid = 424_242;
    let runnerAlive = true;
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
      if (pid === runnerPid && signal === 0) {
        if (runnerAlive) return true;
        throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
      }
      return true;
    }) as typeof process.kill);
    try {
      await writeStatus(root, status(runId, { runnerPid, updatedAt: Date.now() }));
      const deliveredWithoutReceipt = await controlPiSubagentRuns(root, runId, 'stop', {
        onMailboxWritesSettled: () => { runnerAlive = false; },
      });
      expect(deliveredWithoutReceipt).toBe(0);

      runnerAlive = true;
      const seenControls = new Set(readdirSync(path.join(root, runId, 'controls')));
      const deliveredAfterFastExit = await controlPiSubagentRuns(root, runId, 'stop', {
        onMailboxWritesSettled: () => {
          runnerAlive = false;
          const controlsDir = path.join(root, runId, 'controls');
          const nextFile = readdirSync(controlsDir).find((file) => file.endsWith('.json') && !seenControls.has(file))!;
          const control = JSON.parse(readFileSync(path.join(controlsDir, nextFile), 'utf8')) as { requestId: string };
          const receiptsDir = path.join(root, runId, 'control-receipts');
          mkdirSync(receiptsDir, { recursive: true });
          writeFileSync(
            path.join(receiptsDir, `${control.requestId}.json`),
            `${JSON.stringify({ version: 1, requestId: control.requestId, accepted: true })}\n`,
          );
        },
      });
      expect(deliveredAfterFastExit).toBe(1);
    } finally {
      killSpy.mockRestore();
    }
  });

  it('keeps retrying a locked control receipt within the remaining deadline after terminal status or fast exit', async () => {
    const root = await makeRoot();
    const terminalRunId = '123e4567-e89b-42d3-a456-426614174019';
    const statusPath = path.join(root, terminalRunId, 'status.json');
    await writeStatus(root, status(terminalRunId, { runnerPid: process.pid, updatedAt: Date.now() }));

    let waitingForReceipt = false;
    let transitioned = false;
    let receiptPath = '';
    let receiptBusyLeft = 6;
    fsKnobs.onOpen = async (file) => {
      if (waitingForReceipt && !transitioned && file === statusPath) {
        transitioned = true;
        const [control] = await readControls(root, terminalRunId);
        const requestId = String(control!.requestId);
        const receiptsDir = path.join(root, terminalRunId, 'control-receipts');
        receiptPath = path.join(receiptsDir, `${requestId}.json`);
        await mkdir(receiptsDir, { recursive: true });
        await writeFile(
          receiptPath,
          `${JSON.stringify({ version: 1, requestId, accepted: true })}\n`,
        );
        await writeStatus(root, status(terminalRunId, {
          runnerPid: process.pid,
          state: 'stopped',
          stopRequested: true,
          updatedAt: Date.now(),
        }));
        return;
      }
      if (receiptPath && file === receiptPath && receiptBusyLeft > 0) {
        receiptBusyLeft -= 1;
        throw Object.assign(new Error('EBUSY: prolonged sharing lock on receipt'), { code: 'EBUSY' });
      }
    };

    const deliveredAfterTerminal = await controlPiSubagentRuns(root, terminalRunId, 'stop', {
      onMailboxWritesSettled: () => { waitingForReceipt = true; },
    });
    expect(transitioned).toBe(true);
    expect(receiptBusyLeft).toBe(0);
    expect(deliveredAfterTerminal).toBe(1);

    const fastExitRunId = '123e4567-e89b-42d3-a456-426614174020';
    const runnerPid = 424_243;
    let runnerAlive = true;
    let fastExitReceiptPath = '';
    let fastExitBusyLeft = 6;
    fsKnobs.onOpen = (file) => {
      if (fastExitReceiptPath && file === fastExitReceiptPath && fastExitBusyLeft > 0) {
        fastExitBusyLeft -= 1;
        throw Object.assign(new Error('EPERM: prolonged sharing lock on fast-exit receipt'), { code: 'EPERM' });
      }
    };
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
      if (pid === runnerPid && signal === 0) {
        if (runnerAlive) return true;
        throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
      }
      return true;
    }) as typeof process.kill);
    try {
      await writeStatus(root, status(fastExitRunId, { runnerPid, updatedAt: Date.now() }));
      const deliveredAfterFastExit = await controlPiSubagentRuns(root, fastExitRunId, 'stop', {
        onMailboxWritesSettled: () => {
          runnerAlive = false;
          const controlsDir = path.join(root, fastExitRunId, 'controls');
          const [controlFile] = readdirSync(controlsDir).filter((file) => file.endsWith('.json'));
          const control = JSON.parse(readFileSync(path.join(controlsDir, controlFile!), 'utf8')) as { requestId: string };
          const receiptsDir = path.join(root, fastExitRunId, 'control-receipts');
          fastExitReceiptPath = path.join(receiptsDir, `${control.requestId}.json`);
          mkdirSync(receiptsDir, { recursive: true });
          writeFileSync(
            fastExitReceiptPath,
            `${JSON.stringify({ version: 1, requestId: control.requestId, accepted: true })}\n`,
          );
        },
      });
      expect(fastExitBusyLeft).toBe(0);
      expect(deliveredAfterFastExit).toBe(1);
    } finally {
      killSpy.mockRestore();
    }
  });

  describe('native Win32 process probe fast path', () => {
    const restores: Array<() => void> = [];

    function useWin32(): void {
      const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
      Object.defineProperty(process, 'platform', { ...original, value: 'win32' });
      restores.push(() => Object.defineProperty(process, 'platform', original));
    }

    function stubAlivePid(targetPid: number): void {
      const real = process.kill.bind(process);
      const spy = vi.spyOn(process, 'kill').mockImplementation(
        ((pid: number, signal?: NodeJS.Signals | number) => (
          signal === 0 && pid === targetPid ? true : real(pid, signal)
        )) as typeof process.kill,
      );
      restores.push(() => spy.mockRestore());
    }

    afterEach(() => {
      restores.splice(0).forEach((restore) => restore());
      childProcess.spawnSync.mockReset();
      childProcess.spawnSync.mockImplementation(() => ({ status: 0, stdout: '' }));
    });

    it('verifies runner identity, owner start time, approval scope, and recovery inventory without spawning powershell.exe', async () => {
      useWin32();
      const runnerPid = 880_101;
      const foreignOwnerPid = 880_202;
      const runnerScript = 'C:\\runs\\win32-fast\\runner.cjs';
      const nowSec = Math.round(Date.now() / 1_000);
      const ownerStartSec = nowSec - 600;
      stubAlivePid(runnerPid);
      stubAlivePid(foreignOwnerPid);

      windowsProbe.readWindowsProcessCommandLine.mockImplementation((pid: number) => (
        pid === runnerPid ? { status: 'text', text: `node.exe ${runnerScript} config.json` } : { status: 'unreadable' }
      ));
      windowsProbe.readWindowsProcessStartTimeSec.mockImplementation((pid: number) => (
        pid === foreignOwnerPid ? ownerStartSec : null
      ));
      windowsProbe.readWindowsRecoveryProcessInventory.mockReturnValue(['node.exe other.js']);

      const asyncProbeSpy = vi.fn(async () => ({ stdout: '', stderr: '' }));
      childProcess.asyncProbe = asyncProbeSpy;
      childProcess.spawnSync.mockClear();

      const runnerStatus = status('123e4567-e89b-42d3-a456-4266141740f1', {
        runnerPid,
        runnerScript,
        runtimeOwnerId: `${foreignOwnerPid}.${ownerStartSec}:scope-win32`,
      });
      expect(verifyPiSubagentRunnerIdentity(runnerStatus)).toBe(true);
      expect(piSubagentControlOwnership(runnerStatus, process.pid)).toBe('foreign-live');
      await expect(piSubagentApprovalScope(runnerStatus, 'current-owner', process.pid, 'session-1'))
        .resolves.toBe('refused');

      windowsProbe.readWindowsProcessStartTimeSec.mockReturnValue(nowSec - 5);
      expect(piSubagentControlOwnership(runnerStatus, process.pid)).toBe('orphaned');
      await expect(piSubagentApprovalScope(runnerStatus, 'current-owner', process.pid, 'session-1'))
        .resolves.toBe('adopted');

      const agentHome = await makeRoot();
      const runDir = path.join(piSubagentRunRoot(agentHome, 'session-1'), '123e4567-e89b-42d3-a456-4266141740f2');
      await mkdir(runDir, { recursive: true });
      await writeFile(path.join(runDir, 'config.json'), JSON.stringify({
        version: 1,
        runId: '123e4567-e89b-42d3-a456-4266141740f2',
        runDir,
        taskId: 'tool-win32',
        parentSessionId: 'session-1',
        runtimeOwnerId: `${process.pid}:scope`,
        cwd: runDir,
        binary: 'pi',
        title: 'win32 recovery fixture',
        description: 'win32 recovery fixture',
        tasks: [{ childId: 'child-1', sessionId: 'sess-win32-1', agent: 'scout' }],
      }));
      await writeFile(path.join(runDir, 'status.json'), Buffer.alloc(64));

      await expect(stopAllPiSubagentRunsForExit(agentHome, 0, {
        hostPid: process.pid,
        killUnresponsiveRunners: true,
      })).resolves.toBe(true);

      const powershellCalls = childProcess.spawnSync.mock.calls.filter((call) => call[0] === 'powershell.exe');
      expect(powershellCalls).toEqual([]);
      expect(asyncProbeSpy).not.toHaveBeenCalled();
    });
  });

  it('hydrates updatedAt from heartbeat and falls back cleanly for legacy run directories', async () => {
    const agentHome = await makeRoot();
    const root = piSubagentRunRoot(agentHome, 'session-hb');
    const now = Date.now();
    const runId = '123e4567-e89b-42d3-a456-426614174091';
    const staleTimestamp = now - 30_000;
    const base = status(runId, {
      runnerPid: 999_999,
      runnerInstanceId: 'runner-hb-1',
      updatedAt: staleTimestamp,
      startedAt: staleTimestamp,
    });
    await writeStatus(root, base);

    expect(await hasActivePiSubagentRuns(agentHome)).toBe(false);
    expect(hasActivePiSubagentRunsSync(agentHome)).toBe(false);

    const runDir = path.join(root, runId);
    await writeFile(
      path.join(runDir, 'heartbeat'),
      `${JSON.stringify({ version: 1, runnerInstanceId: 'wrong-instance', at: now })}\n`,
    );
    expect(await hasActivePiSubagentRuns(agentHome)).toBe(false);

    await writeFile(
      path.join(runDir, 'heartbeat'),
      `${JSON.stringify({ version: 1, runnerInstanceId: 'runner-hb-1', at: now })}\n`,
    );
    expect(await hasActivePiSubagentRuns(agentHome)).toBe(true);
    expect(hasActivePiSubagentRunsSync(agentHome)).toBe(true);

    const listed = await listPiSubagentRuns(root);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.updatedAt).toBe(now);
  });

  it('hydrates slim interim status from output and usage-segments sidecars and ignores unsafe refs', async () => {
    const root = await makeRoot();
    const runId = '123e4567-e89b-42d3-a456-426614174092';
    const runDir = path.join(root, runId);
    const slimStatus = {
      ...status(runId, { updatedAt: Date.now() }),
      tasks: [
        {
          childId: 'child-1',
          sessionId: 'sess-1',
          agent: 'scout',
          status: 'running',
          outputRef: 'child-1.txt',
        },
        {
          childId: 'child-2',
          sessionId: 'sess-2',
          agent: 'worker',
          status: 'running',
          outputRef: '../escape.txt',
        },
      ],
    };
    await writeStatus(root, slimStatus as unknown as PiSubagentRunStatus);
    await mkdir(path.join(runDir, 'outputs'), { recursive: true });
    await writeFile(path.join(runDir, 'outputs', 'child-1.txt'), 'sidecar task output');
    await writeFile(
      path.join(runDir, 'usage-segments.jsonl'),
      `${JSON.stringify({
        childId: 'child-1',
        segment: { id: 'child-1:1', model: 'claude-haiku-4-5', input: 12, output: 8, cacheRead: 0, cacheWrite: 0, cost: 0.002 },
      })}\n{"partial":`,
    );

    const [hydrated] = await listPiSubagentRuns(root);
    expect(hydrated?.tasks[0]?.output).toBe('sidecar task output');
    expect(hydrated?.tasks[0]?.outputRef).toBeUndefined();
    expect(hydrated?.tasks[1]?.output).toBeUndefined();
    expect(hydrated?.usageSegments).toEqual([
      { id: 'child-1:1', model: 'claude-haiku-4-5', input: 12, output: 8, cacheRead: 0, cacheWrite: 0, cost: 0.002 },
    ]);
    expect(hydrated?.tasks[0]?.usageSegments).toEqual([
      { id: 'child-1:1', model: 'claude-haiku-4-5', input: 12, output: 8, cacheRead: 0, cacheWrite: 0, cost: 0.002 },
    ]);
  });

  it('slices sidecar usageSegments to published usageSegmentCount and omits incomplete snapshots', async () => {
    const root = await makeRoot();
    const runId = '123e4567-e89b-42d3-a456-426614174093';
    const childId = `${runId}-1`;
    const runDir = path.join(root, runId);
    const seg1 = { id: 'child-1:1', model: 'claude-haiku-4-5', input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.001 };
    const seg2 = { id: 'child-1:2', model: 'claude-haiku-4-5', input: 20, output: 10, cacheRead: 0, cacheWrite: 0, cost: 0.002 };

    await writeStatus(root, {
      ...status(runId, { updatedAt: Date.now() }),
      usageSegmentCount: 1,
      tasks: [{ ...status(runId).tasks[0]!, usageSegmentCount: 1 }],
    } as unknown as PiSubagentRunStatus);
    await writeFile(
      path.join(runDir, 'usage-segments.jsonl'),
      `${JSON.stringify({ childId, segment: seg1 })}\n${JSON.stringify({ childId, segment: seg2 })}\n`,
    );

    const [sliced] = await listPiSubagentRuns(root);
    expect(sliced?.usageSegmentCount).toBeUndefined();
    expect(sliced?.tasks[0]?.usageSegmentCount).toBeUndefined();
    expect(sliced?.usageSegments).toEqual([seg1]);
    expect(sliced?.tasks[0]?.usageSegments).toEqual([seg1]);

    await writeStatus(root, {
      ...status(runId, { updatedAt: Date.now() }),
      usageSegmentCount: 0,
      tasks: [{ ...status(runId).tasks[0]!, usageSegmentCount: 0 }],
    } as unknown as PiSubagentRunStatus);
    const [zeroSnapshot] = await listPiSubagentRuns(root);
    expect(zeroSnapshot?.usageSegments).toBeUndefined();
    expect(zeroSnapshot?.tasks[0]?.usageSegments).toBeUndefined();

    await writeStatus(root, {
      ...status(runId, { updatedAt: Date.now() }),
      usageSegmentCount: 3,
      tasks: [{ ...status(runId).tasks[0]!, usageSegmentCount: 3 }],
    } as unknown as PiSubagentRunStatus);
    const [incomplete] = await listPiSubagentRuns(root);
    expect(incomplete?.usageSegments).toBeUndefined();
    expect(incomplete?.tasks[0]?.usageSegments).toBeUndefined();
  });

  it('reads a stable prefix when usage-segments.jsonl grows between stat and read', async () => {
    const root = await makeRoot();
    const runId = '123e4567-e89b-42d3-a456-426614174094';
    const childId = `${runId}-1`;
    const runDir = path.join(root, runId);
    const segmentsFile = path.join(runDir, 'usage-segments.jsonl');
    const seg1 = { id: 'child-1:1', model: 'claude-haiku-4-5', input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.001 };
    const seg2 = { id: 'child-1:2', model: 'claude-haiku-4-5', input: 20, output: 10, cacheRead: 0, cacheWrite: 0, cost: 0.002 };

    await writeStatus(root, {
      ...status(runId, { updatedAt: Date.now() }),
      usageSegmentCount: 1,
      tasks: [{ ...status(runId).tasks[0]!, usageSegmentCount: 1 }],
    } as unknown as PiSubagentRunStatus);
    await writeFile(segmentsFile, `${JSON.stringify({ childId, segment: seg1 })}\n`);

    let appendedDuringRead = false;
    fsKnobs.onRead = async (file) => {
      if (appendedDuringRead || file !== segmentsFile) return;
      appendedDuringRead = true;
      await appendFile(segmentsFile, `${JSON.stringify({ childId, segment: seg2 })}\n`);
    };

    const [hydrated] = await listPiSubagentRuns(root);
    expect(appendedDuringRead).toBe(true);
    expect(hydrated?.usageSegments).toEqual([seg1]);
    expect(hydrated?.tasks[0]?.usageSegments).toEqual([seg1]);
  });

  it('skips non-directory outputs and rejects oversized heartbeat in sync liveness check', async () => {
    const agentHome = await makeRoot();
    const root = piSubagentRunRoot(agentHome, 'session-sync-bounds');
    const now = Date.now();
    const runId = '123e4567-e89b-42d3-a456-426614174095';
    const runDir = path.join(root, runId);
    await writeStatus(root, {
      ...status(runId, {
        runnerPid: 999_999,
        runnerInstanceId: 'runner-bounds',
        startedAt: now - 30_000,
        updatedAt: now - 30_000,
      }),
      tasks: [{ ...status(runId).tasks[0]!, outputRef: 'child-1.txt' }],
    } as unknown as PiSubagentRunStatus);
    await writeFile(path.join(runDir, 'outputs'), 'not-a-directory');
    await writeFile(
      path.join(runDir, 'heartbeat'),
      `${JSON.stringify({ version: 1, runnerInstanceId: 'runner-bounds', at: now, pad: 'X'.repeat(2048) })}\n`,
    );

    expect(hasActivePiSubagentRunsSync(agentHome)).toBe(false);
    const listed = await listPiSubagentRuns(root);
    expect(listed).toEqual([]);
  });

  it('withholds interim cumulative usage when usage-segments.jsonl exhausts read retries so the next poll recovers attribution', async () => {
    const root = await makeRoot();
    const runId = '123e4567-e89b-42d3-a456-426614174096';
    const childId = `${runId}-1`;
    const runDir = path.join(root, runId);
    const segmentsFile = path.join(runDir, 'usage-segments.jsonl');
    const seg1 = { id: 'child-1:1', model: 'claude-haiku-4-5', input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.001 };
    const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.001 };

    await writeStatus(root, {
      ...status(runId, { updatedAt: Date.now(), usage, totalTokens: 15 }),
      usageSegmentCount: 1,
      tasks: [{ ...status(runId).tasks[0]!, usage, usageSegmentCount: 1 }],
    } as unknown as PiSubagentRunStatus);
    await writeFile(segmentsFile, `${JSON.stringify({ childId, segment: seg1 })}\n`);

    let busyFailuresLeft = 5;
    fsKnobs.onOpen = (file) => {
      if (file === segmentsFile && busyFailuresLeft > 0) {
        busyFailuresLeft -= 1;
        throw Object.assign(new Error('EBUSY: simulated sharing conflict exceeding retry budget'), { code: 'EBUSY' });
      }
    };

    const [whileBusy] = await listPiSubagentRuns(root);
    expect(busyFailuresLeft).toBe(0);
    expect(whileBusy?.usageSegments).toBeUndefined();
    expect(whileBusy?.usage).toBeUndefined();
    expect(whileBusy?.totalTokens).toBeUndefined();
    expect(whileBusy?.tasks[0]?.usage).toBeUndefined();

    const [afterRetry] = await listPiSubagentRuns(root);
    expect(afterRetry?.usage).toEqual(usage);
    expect(afterRetry?.totalTokens).toBe(15);
    expect(afterRetry?.usageSegments).toEqual([seg1]);
    expect(afterRetry?.tasks[0]?.usage).toEqual(usage);
    expect(afterRetry?.tasks[0]?.usageSegments).toEqual([seg1]);
  });

  it('deduplicates repeated segment ids in usage-segments.jsonl and withholds usage until unique count matches', async () => {
    const root = await makeRoot();
    const runId = '123e4567-e89b-42d3-a456-426614174097';
    const childId = `${runId}-1`;
    const runDir = path.join(root, runId);
    const segmentsFile = path.join(runDir, 'usage-segments.jsonl');
    const seg1 = { id: 'child-1:1', model: 'claude-haiku-4-5', input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.001 };
    const seg2 = { id: 'child-1:2', model: 'claude-haiku-4-5', input: 2, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.002 };
    const seg3 = { id: 'child-1:3', model: 'claude-haiku-4-5', input: 3, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.003 };
    const usage = { input: 6, output: 3, cacheRead: 0, cacheWrite: 0, cost: 0.006 };

    await writeStatus(root, {
      ...status(runId, { updatedAt: Date.now(), usage, totalTokens: 9 }),
      usageSegmentCount: 3,
      tasks: [{ ...status(runId).tasks[0]!, usage, usageSegmentCount: 3 }],
    } as unknown as PiSubagentRunStatus);
    await writeFile(
      segmentsFile,
      [
        JSON.stringify({ childId, segment: seg1 }),
        JSON.stringify({ childId, segment: seg1 }),
        JSON.stringify({ childId, segment: seg2 }),
      ].join('\n') + '\n',
    );

    const [withDuplicates] = await listPiSubagentRuns(root);
    expect(withDuplicates?.usage).toBeUndefined();
    expect(withDuplicates?.totalTokens).toBeUndefined();
    expect(withDuplicates?.usageSegments).toBeUndefined();

    await writeFile(
      segmentsFile,
      [
        JSON.stringify({ childId, segment: seg1 }),
        JSON.stringify({ childId, segment: seg1 }),
        JSON.stringify({ childId, segment: seg2 }),
        JSON.stringify({ childId, segment: seg3 }),
      ].join('\n') + '\n',
    );

    const [complete] = await listPiSubagentRuns(root);
    expect(complete?.usage).toEqual(usage);
    expect(complete?.usageSegments?.map((seg) => seg.id)).toEqual(['child-1:1', 'child-1:2', 'child-1:3']);
  });

  it('retries transient EBUSY on outputs dir stat during recordPiSubagentRunnerFailure', async () => {
    const root = await makeRoot();
    const runId = '123e4567-e89b-42d3-a456-426614174098';
    const runDir = path.join(root, runId);
    const outputsDir = path.join(runDir, 'outputs');
    const completedChild = `${runId}-1`;
    const runningChild = `${runId}-2`;
    await mkdir(outputsDir, { recursive: true });
    await writeFile(path.join(outputsDir, 'child-1.txt'), 'completed answer');
    await writeFile(path.join(runDir, 'config.json'), `${JSON.stringify({
      version: 1,
      runId,
      taskId: 'tool-host-failure-retry',
      parentSessionId: 'session-1',
      runtimeOwnerId: 'owner-a',
      runDir,
      cwd: root,
      binary: '/pi',
      tasks: [
        { childId: completedChild, sessionId: completedChild, agent: 'scout', task: 'a', tools: 'read', profilePrompt: 'a', provider: 'cindy' },
        { childId: runningChild, sessionId: runningChild, agent: 'scout', task: 'b', tools: 'read', profilePrompt: 'b', provider: 'cindy' },
      ],
    })}\n`);
    await writeFile(path.join(runDir, 'status.json'), `${JSON.stringify({
      ...status(runId),
      taskId: 'tool-host-failure-retry',
      tasks: [
        { childId: completedChild, sessionId: completedChild, agent: 'scout', status: 'completed', outputRef: 'child-1.txt', endedAt: 30, usageSegmentCount: 0 },
        { childId: runningChild, sessionId: runningChild, agent: 'scout', status: 'running', usageSegmentCount: 0 },
      ],
    })}\n`);

    let busyLeft = 1;
    fsKnobs.onLstat = (file) => {
      if (file === outputsDir && busyLeft > 0) {
        busyLeft -= 1;
        throw Object.assign(new Error('EBUSY: simulated outputs stat lock'), { code: 'EBUSY' });
      }
    };

    await recordPiSubagentRunnerFailure(runDir, 'host process exited');
    expect(busyLeft).toBe(0);
    const [recorded] = await listPiSubagentRuns(root);
    expect(recorded?.state).toBe('failed');
    expect(recorded?.tasks[0]).toMatchObject({ status: 'completed', output: 'completed answer', endedAt: 30 });
    expect(recorded?.tasks[1]).toMatchObject({ status: 'failed', error: 'host process exited' });
  });

  it('preserves unresolved outputRef in failed status.json when outputs dir stat exhausts retries', async () => {
    const root = await makeRoot();
    const runId = '123e4567-e89b-42d3-a456-426614174099';
    const runDir = path.join(root, runId);
    const outputsDir = path.join(runDir, 'outputs');
    const completedChild = `${runId}-1`;
    const runningChild = `${runId}-2`;
    await mkdir(outputsDir, { recursive: true });
    await writeFile(path.join(outputsDir, 'child-1.txt'), 'completed answer');
    await writeFile(path.join(runDir, 'config.json'), `${JSON.stringify({
      version: 1,
      runId,
      taskId: 'tool-host-failure-preserve',
      parentSessionId: 'session-1',
      runtimeOwnerId: 'owner-a',
      runDir,
      cwd: root,
      binary: '/pi',
      tasks: [
        { childId: completedChild, sessionId: completedChild, agent: 'scout', task: 'a', tools: 'read', profilePrompt: 'a', provider: 'cindy' },
        { childId: runningChild, sessionId: runningChild, agent: 'scout', task: 'b', tools: 'read', profilePrompt: 'b', provider: 'cindy' },
      ],
    })}\n`);
    await writeFile(path.join(runDir, 'status.json'), `${JSON.stringify({
      ...status(runId),
      taskId: 'tool-host-failure-preserve',
      tasks: [
        { childId: completedChild, sessionId: completedChild, agent: 'scout', status: 'completed', outputRef: 'child-1.txt', endedAt: 30, usageSegmentCount: 0 },
        { childId: runningChild, sessionId: runningChild, agent: 'scout', status: 'running', usageSegmentCount: 0 },
      ],
    })}\n`);

    let busyLeft = 5;
    fsKnobs.onLstat = (file) => {
      if (file === outputsDir && busyLeft > 0) {
        busyLeft -= 1;
        throw Object.assign(new Error('EBUSY: simulated prolonged outputs stat lock'), { code: 'EBUSY' });
      }
    };

    await recordPiSubagentRunnerFailure(runDir, 'host process exited');
    expect(busyLeft).toBe(0);

    const raw = JSON.parse(await readFile(path.join(runDir, 'status.json'), 'utf8')) as {
      state: string;
      tasks: Array<{ childId: string; status: string; output?: string; outputRef?: string }>;
    };
    expect(raw.state).toBe('failed');
    expect(raw.tasks[0]?.status).toBe('completed');
    expect(raw.tasks[0]?.output).toBeUndefined();
    expect(raw.tasks[0]?.outputRef).toBe('child-1.txt');

    const [recovered] = await listPiSubagentRuns(root);
    expect(recovered?.state).toBe('failed');
    expect(recovered?.tasks[0]).toMatchObject({ status: 'completed', output: 'completed answer', endedAt: 30 });
    expect(recovered?.tasks[0]?.outputRef).toBeUndefined();
  });
});
