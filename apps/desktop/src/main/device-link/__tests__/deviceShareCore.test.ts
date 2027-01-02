import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { symlinkSync, mkdirSync, mkdtempSync, rmSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { DeviceShareHost, type DeviceShareWorkspace, type DeviceShareAction } from '../deviceShareCore.js';
import { deviceShareWorkspace, isolatedArguments } from '../deviceShareWorkspaceCore.js';
import { createCommandAdmission, COMMAND_NOT_STARTED_MESSAGE } from '../../maker-host/command-admission.js';
import { createCommandConcurrencyGate } from '../../maker-host/command-concurrency-gate.js';
import { sharedCommandGate } from '../../maker-host/shared-command-gate.js';
import { listTaskExecutorProcesses } from '../../process-monitor/codex-process-registry.js';
import { resourceGovernor } from '../../resource-governor/index.js';
import { resolveInstalledPowerShell } from '../../remote-agent/windowsPowerShell.js';
import * as atomicFile from '../../utils/atomicWriteFile.js';
import type { DeviceSharePolicy } from '../../../shared/deviceShare.js';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const guest = { shareId: 'share', memberId: 'member', memberVersion: 1, guestSubject: 'user', isCurrent: () => true };
const policy: DeviceSharePolicy = { directories: ['project'], worktree: 'optional', maxPermissionMode: 'ask' };
const prepare = { op: 'prepare', shareId: 'share', clientId: randomUUID(), workingDir: 'project', useWorktree: false, permissionMode: 'ask' };
const read = { kind: 'read', path: 'file' } as const;
const mutations: DeviceShareAction[] = [
  { kind: 'shell', command: 'echo hello' }, { kind: 'mkdir', path: 'folder' },
  { kind: 'write', path: 'file', content: 'sample' },
  { kind: 'edit', path: 'file', oldText: 'old', newText: 'new', replaceAll: true },
];

function setup(canExecute = () => true) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'device-share-')));
  roots.push(root);
  const workspace: DeviceShareWorkspace = { open: vi.fn(async (cwd: string) => ({ cwd })), run: vi.fn(async () => ({ text: 'output' })) };
  const host = new DeviceShareHost(root, workspace, () => true, canExecute);
  host.update('share', policy);
  const call = (raw: unknown) => host.handle(guest, raw);
  const allocate = async (overrides = {}) => {
    const row = await call({ ...prepare, ...overrides });
    if (!('workspaceId' in row) || !row.workspaceId) throw new Error('missing workspace');
    return row.workspaceId;
  };
  return { root, workspace, host, call, allocate };
}

function execute(workspaceId: string, action: DeviceShareAction = read) {
  return { op: 'execute', workspaceId, action, requestId: randomUUID() };
}

const heavy: DeviceShareAction = { kind: 'shell', command: 'pnpm test' };
const light: DeviceShareAction = { kind: 'shell', command: 'pwd' };

function limited(limits: { total: number; heavy: number }, giveUpAfterMs = 0, canExecute = () => true) {
  const shared = setup(canExecute);
  const clock = { now: 0 };
  const gate = createCommandConcurrencyGate({
    readMaxConcurrent: () => limits, log: { info() {}, warn() {} }, repumpIntervalMs: 20, now: () => clock.now,
  });
  shared.workspace.admit = (scope, command, signal) => createCommandAdmission(gate, scope)({ command, signal, giveUpAfterMs });
  const occupy = () => gate.acquire({ toolUseId: 'local', sessionId: 'local', heavy: true });
  const approve = async (workspaceId: string, action: DeviceShareAction) =>
    shared.call({ ...execute(workspaceId, action), approved: true });
  return { ...shared, clock, gate, occupy, approve };
}

describe('shared commands follow the resource limits of the computer that runs them', () => {
  it('reports a heavy command as not started while the limit is used up, then runs it once a slot frees', async () => {
    const { workspace, allocate, approve, gate, occupy } = limited({ total: 0, heavy: 1 });
    const workspaceId = await allocate();
    await occupy();
    expect(await approve(workspaceId, heavy)).toEqual({ text: COMMAND_NOT_STARTED_MESSAGE, exitCode: 75 });
    expect(workspace.run).not.toHaveBeenCalled();
    expect(gate.snapshot()).toEqual({ running: 1, queued: 0 });
    gate.release('local', 'done');
    expect(await approve(workspaceId, heavy)).toEqual({ text: 'output' });
    expect(gate.snapshot()).toEqual({ running: 0, queued: 0 });
  });

  it('keeps the place of a retried command so that it cannot be held back forever', async () => {
    const { allocate, approve, occupy, clock } = limited({ total: 0, heavy: 1 });
    const workspaceId = await allocate();
    await occupy();
    for (const now of [0, 70_000]) {
      clock.now = now;
      expect(await approve(workspaceId, heavy)).toMatchObject({ exitCode: 75 });
    }
    clock.now = 125_000;
    expect(await approve(workspaceId, heavy)).toEqual({ text: 'output' });
  });

  it('clears queue credit once a retried command starts immediately so a later command still respects the limit', async () => {
    const { workspace, allocate, approve, gate, occupy, clock } = limited({ total: 0, heavy: 1 });
    const workspaceId = await allocate();
    await occupy();
    for (const now of [0, 70_000]) {
      clock.now = now;
      expect(await approve(workspaceId, heavy)).toMatchObject({ exitCode: 75 });
    }
    gate.release('local', 'done');
    clock.now = 71_000;
    expect(await approve(workspaceId, heavy)).toEqual({ text: 'output' });
    await occupy();
    clock.now = 125_000;
    expect(await approve(workspaceId, heavy)).toEqual({ text: COMMAND_NOT_STARTED_MESSAGE, exitCode: 75 });
    expect(workspace.run).toHaveBeenCalledTimes(1);
  });

  it('keeps small commands out of the limit in automatic mode and counts them under a fixed limit', async () => {
    const automatic = limited({ total: 0, heavy: 1 });
    await automatic.occupy();
    expect(await automatic.approve(await automatic.allocate(), light)).toEqual({ text: 'output' });
    const fixed = limited({ total: 1, heavy: 1 });
    await fixed.occupy();
    expect(await fixed.approve(await fixed.allocate(), light)).toMatchObject({ exitCode: 75 });
  });

  it('never holds back file operations', async () => {
    const { workspace, allocate, approve, occupy } = limited({ total: 1, heavy: 1 });
    const workspaceId = await allocate();
    await occupy();
    const files = [read, { kind: 'list', path: '.' } as const, ...mutations.filter(action => action.kind !== 'shell')];
    for (const action of files) expect(await approve(workspaceId, action)).toEqual({ text: 'output' });
    expect(workspace.run).toHaveBeenCalledTimes(files.length);
  });

  it('frees the slot when a command fails', async () => {
    const { workspace, allocate, approve, gate } = limited({ total: 1, heavy: 1 });
    vi.mocked(workspace.run).mockRejectedValueOnce(new Error('DEVICE_SHARE_INTERRUPTED'));
    await expect(approve(await allocate(), heavy)).rejects.toThrow('INTERRUPTED');
    expect(gate.snapshot()).toEqual({ running: 0, queued: 0 });
  });

  it('does not mark the worktree as used by a command that was not started', async () => {
    const { workspace, host, allocate, approve, occupy, call } = limited({ total: 0, heavy: 1 });
    workspace.release = vi.fn(async () => undefined);
    const workspaceId = await allocate({ useWorktree: true, projectRoot: 'project' });
    await occupy();
    const pending = approve(workspaceId, heavy);
    expect(host.hasSharedExecution()).toBe(false);
    expect(await pending).toMatchObject({ exitCode: 75 });
    expect(host.hasSharedExecution()).toBe(false);
    await expect(call({ op: 'release', workspaceId })).resolves.toEqual({ released: true });
  });

  it('denies execution and releases the slot when leaving begins while waiting for admission', async () => {
    let allowed = true;
    const shared = limited({ total: 0, heavy: 1 }, 0, () => allowed);
    const { workspace, host, allocate, approve, gate } = shared;
    const workspaceId = await allocate();
    const admit = shared.workspace.admit!;
    shared.workspace.admit = async (...args) => {
      expect(host.hasSharedExecution()).toBe(false);
      const permit = await admit(...args);
      expect(gate.snapshot().running).toBe(1);
      allowed = false;
      return permit;
    };
    await expect(approve(workspaceId, heavy)).rejects.toThrow('DEVICE_SHARE_DENIED');
    expect(workspace.run).not.toHaveBeenCalled();
    expect(host.hasSharedExecution()).toBe(false);
    expect(gate.snapshot()).toEqual({ running: 0, queued: 0 });
  });

  it.each(['cancel', 'revoke', 'downgrade', 'account change', 'membership change'])(
    'starts nothing and leaves the queue after a %s', async change => {
      const { workspace, host, call, allocate, gate, occupy } = limited({ total: 0, heavy: 1 }, 60_000);
      const workspaceId = await allocate();
      await occupy();
      let member = true;
      const request = { ...execute(workspaceId, heavy), approved: true };
      const pending = host.handle({ ...guest, isCurrent: () => member }, request);
      const settled = expect(pending).rejects.toThrow();
      await vi.waitFor(() => expect(gate.snapshot()).toEqual({ running: 1, queued: 1 }));
      if (change === 'cancel') await call({ op: 'cancel', workspaceId, requestId: request.requestId });
      else if (change === 'revoke') host.update('share', null);
      else if (change === 'downgrade') host.update('share', { ...policy, maxPermissionMode: 'plan' });
      else if (change === 'account change') host.close();
      else member = false;
      await settled;
      expect(workspace.run).not.toHaveBeenCalled();
      expect(gate.snapshot()).toEqual({ running: 1, queued: 0 });
    });

  it.each(['cancel', 'revoke', 'downgrade', 'account change', 'membership change'])(
    'starts nothing and frees the slot when a %s lands as the slot is granted', async change => {
      const shared = limited({ total: 0, heavy: 1 });
      const { workspace, host, call, allocate, gate } = shared;
      const workspaceId = await allocate();
      const admit = shared.workspace.admit!;
      let member = true;
      let request!: ReturnType<typeof execute> & { approved: true };
      shared.workspace.admit = async (...args) => {
        const permit = await admit(...args);
        if (change === 'cancel') await call({ op: 'cancel', workspaceId, requestId: request.requestId });
        else if (change === 'revoke') host.update('share', null);
        else if (change === 'downgrade') host.update('share', { ...policy, maxPermissionMode: 'plan' });
        else if (change === 'account change') host.close();
        else member = false;
        expect(gate.snapshot().running).toBe(1);
        return permit;
      };
      request = { ...execute(workspaceId, heavy), approved: true };
      await expect(host.handle({ ...guest, isCurrent: () => member }, request)).rejects.toThrow();
      expect(workspace.run).not.toHaveBeenCalled();
      expect(gate.snapshot()).toEqual({ running: 0, queued: 0 });
    });

  it('uses the same gate as local commands and gives up without spending the remote call deadline', async () => {
    vi.spyOn(resourceGovernor(), 'commandLimits').mockReturnValue({ total: 0, heavy: 1 });
    const gate = sharedCommandGate();
    await gate.acquire({ toolUseId: 'local', sessionId: 'local', heavy: true });
    try {
      const startedAt = Date.now();
      const permit = await deviceShareWorkspace.admit!('shared', 'pnpm test', new AbortController().signal);
      expect(permit.status).toBe('refused');
      expect(Date.now() - startedAt).toBeLessThan(5_000);
    } finally { gate.release('local', 'done'); }
  });

  it('caps build threads and registers the process for the priority setting', async () => {
    const { root } = setup();
    vi.spyOn(resourceGovernor(), 'commandThreadSettings').mockReturnValue({
      capToolchainThreads: true, processPriority: 'low', keepProjectWorkers: true,
    });
    vi.stubEnv('CARGO_BUILD_JOBS', undefined);
    vi.stubEnv('GOMAXPROCS', '3');
    try {
      const command = process.platform === 'win32'
        ? 'Start-Sleep -Seconds 1; echo "$env:CARGO_BUILD_JOBS/$env:GOMAXPROCS"'
        : 'sleep 1; echo "$CARGO_BUILD_JOBS/$GOMAXPROCS"';
      const before = listTaskExecutorProcesses().length;
      const running = deviceShareWorkspace.run(root, { kind: 'shell', command, timeout: 15 }, root, new AbortController().signal);
      await vi.waitFor(() => expect(listTaskExecutorProcesses()).toHaveLength(before + 1));
      expect((await running).text.trim()).toMatch(/^[1-9]\d*\/3$/);
      expect(listTaskExecutorProcesses()).toHaveLength(before);
    } finally { vi.unstubAllEnvs(); }
  });

  it('keeps thread counts that the computer already sets explicitly', async () => {
    const { root } = setup();
    vi.spyOn(resourceGovernor(), 'commandThreadSettings').mockReturnValue({
      capToolchainThreads: true, processPriority: 'low', keepProjectWorkers: true,
    });
    for (const name of ['CARGO_BUILD_JOBS', 'GOMAXPROCS', 'RAYON_NUM_THREADS']) vi.stubEnv(name, '3');
    try {
      const command = process.platform === 'win32'
        ? 'echo "$env:CARGO_BUILD_JOBS/$env:GOMAXPROCS/$env:RAYON_NUM_THREADS"'
        : 'echo "$CARGO_BUILD_JOBS/$GOMAXPROCS/$RAYON_NUM_THREADS"';
      const result = await deviceShareWorkspace.run(root, { kind: 'shell', command, timeout: 15 }, root, new AbortController().signal);
      expect(result.text.trim()).toBe('3/3/3');
    } finally { vi.unstubAllEnvs(); }
  });

  it('passes thread limits into the isolated Linux environment', () => {
    const args = isolatedArguments('/project', '/project', false, 'sh', [], { GOMAXPROCS: '3' });
    const at = args.indexOf('GOMAXPROCS');
    expect(args.slice(at - 1, at + 2)).toEqual(['--setenv', 'GOMAXPROCS', '3']);
    expect(at).toBeGreaterThan(args.indexOf('--clearenv'));
    expect(at).toBeLessThan(args.indexOf('--'));
  });
});

describe('device sharing host', () => {
  it('blocks incoming execution during a reversible leave without reserving the request', async () => {
    let held = true;
    const { allocate, workspace, host, call } = setup(() => !held);
    const request = execute(await allocate());
    await expect(call(request)).rejects.toThrow();
    expect(workspace.run).not.toHaveBeenCalled();
    expect(host.hasSharedExecution()).toBe(false);
    held = false;
    await call(request);
    expect(workspace.run).toHaveBeenCalledOnce();
  });

  it('reports only executing actions until the last one settles', async () => {
    const { allocate, workspace, host, call } = setup();
    const notice = () => host.hasSharedExecution();
    expect(notice()).toBe(false);
    const preparing = allocate({ projectRoot: 'project' });
    expect(notice()).toBe(false);
    const workspaceId = await preparing;
    const context = call({ op: 'context', workspaceId }).catch(() => undefined);
    expect(notice()).toBe(false);
    await context;
    const a = call(execute(workspaceId));
    const b = call(execute(workspaceId));
    expect(notice()).toBe(true);
    await Promise.all([a, b]);
    expect(notice()).toBe(false);
    vi.mocked(workspace.run).mockRejectedValueOnce(new Error('interrupted'));
    await expect(call(execute(workspaceId))).rejects.toThrow('interrupted');
    expect(notice()).toBe(false);
    const release = call({ op: 'release', workspaceId });
    expect(notice()).toBe(false);
    await release;
  });

  it.each(['revoked', 'closed', 'unconfirmed'])('rechecks %s worktrees after the last command from a previous owner settles', async state => {
    const { root, workspace, call, host, allocate } = setup();
    const workspaceId = await allocate({ useWorktree: true, projectRoot: 'project' });
    workspace.release = vi.fn(async () => undefined);
    const first = Promise.withResolvers<{ text: string }>();
    const last = Promise.withResolvers<{ text: string }>();
    vi.mocked(workspace.run).mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise);
    const a = call(execute(workspaceId));
    const b = call(execute(workspaceId));
    host.close();
    const restored = new DeviceShareHost(root, workspace, () => true);
    restored.update('share', null);
    const cleanup = restored.cleanupRevoked('share');
    first.resolve({ text: 'late' });
    await expect(a).rejects.toThrow();
    expect(workspace.release).not.toHaveBeenCalled();
    if (state === 'closed') restored.close();
    if (state === 'unconfirmed') last.reject(new Error('DEVICE_SHARE_TERMINATION_UNCONFIRMED'));
    else last.resolve({ text: 'late' });
    await expect(b).rejects.toThrow();
    await cleanup;
    expect(workspace.release).toHaveBeenCalledTimes(state === 'revoked' ? 1 : 0);
  });

  it.each(['clean', 'reauthorized', 'quarantined', 'closed-again'])('resumes only confirmed revocation after return with %s work', async state => {
    const { root, workspace, call, host, allocate } = setup();
    const workspaceId = await allocate({ useWorktree: true, projectRoot: 'project' });
    workspace.release = vi.fn(async () => undefined);
    const action = Promise.withResolvers<{ text: string }>();
    vi.mocked(workspace.run).mockReturnValueOnce(action.promise);
    const pending = call(execute(workspaceId));
    host.update('share', null);
    await host.cleanupRevoked('share');
    host.close();
    const restored = new DeviceShareHost(root, workspace, () => true);
    const cleanup = restored.resumeRevokedCleanup();
    if (state === 'reauthorized') restored.update('share', policy);
    if (state === 'closed-again') restored.close();
    expect(workspace.release).not.toHaveBeenCalled();
    if (state === 'quarantined') action.reject(new Error('DEVICE_SHARE_TERMINATION_UNCONFIRMED'));
    else action.resolve({ text: 'late' });
    await expect(pending).rejects.toThrow();
    await cleanup;
    await new DeviceShareHost(root, workspace, () => true).resumeRevokedCleanup();
    expect(workspace.release).toHaveBeenCalledTimes(['clean', 'closed-again'].includes(state) ? 1 : 0);
  });

  it.each([false, true])('waits for interrupted automatic cleanup before reuse (reauthorized=%s)', async reauthorized => {
    const { root, workspace, call, host, allocate } = setup();
    const workspaceId = await allocate({ useWorktree: true, projectRoot: 'project' });
    const release = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    workspace.release = vi.fn(async () => undefined).mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
    });
    const pending = call(execute(workspaceId));
    host.update('share', null);
    await host.cleanupRevoked('share');
    await expect(pending).rejects.toThrow();
    await started.promise;
    host.close();
    const restored = new DeviceShareHost(root, workspace, () => true);
    const cleanup = restored.resumeRevokedCleanup();
    if (reauthorized) {
      restored.update('share', policy);
      await expect(restored.handle(guest, execute(workspaceId))).rejects.toThrow();
    }
    expect(workspace.release).toHaveBeenCalledTimes(1);
    release.reject(new Error('aborted'));
    await cleanup;
    expect(workspace.release).toHaveBeenCalledTimes(reauthorized ? 1 : 2);
    if (reauthorized) await expect(restored.handle(guest, execute(workspaceId))).resolves.toEqual({ text: 'output' });
  });

  it('finishes metadata cleanup only once after a successful worktree removal crosses a switch', async () => {
    const { root, workspace, host, allocate } = setup();
    const id = await allocate({ useWorktree: true, projectRoot: 'project' });
    const removed = Promise.withResolvers<void>();
    workspace.release = vi.fn(() => removed.promise);
    host.update('share', null);
    const pending = host.cleanupRevoked('share');
    host.close();
    const restored = new DeviceShareHost(root, workspace, () => true);
    const resumed = restored.resumeRevokedCleanup();
    removed.resolve();
    await Promise.all([pending, resumed]);
    expect(workspace.release).toHaveBeenCalledTimes(1);
    expect(readdirSync(root, { recursive: true }).some(name => name.toString().endsWith(id + '.json'))).toBe(false);
  });

  it('keeps deferred revocation cleanup when owner validity ends before close', async () => {
    const { root, workspace } = setup();
    let active = true;
    const host = new DeviceShareHost(root, workspace, () => active);
    host.update('share', policy);
    const { workspaceId } = await host.handle(guest, { ...prepare, useWorktree: true, projectRoot: 'project' }) as { workspaceId: string };
    const started = Promise.withResolvers<void>();
    workspace.release = vi.fn<NonNullable<DeviceShareWorkspace['release']>>(async () => undefined).mockImplementationOnce((_root, _id, signal) => new Promise<void>((_resolve, reject) => {
      started.resolve();
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    host.update('share', null);
    const pending = host.cleanupRevoked('share');
    await started.promise;
    active = false;
    await pending;
    host.close();
    const restored = new DeviceShareHost(root, workspace, () => true);
    await restored.resumeRevokedCleanup();
    expect(workspace.release).toHaveBeenCalledTimes(2);
    expect(readdirSync(root, { recursive: true }).some(name => name.toString().endsWith(workspaceId + '.json'))).toBe(false);
  });

  it('counts in-flight requests against the owner replay limit before dispatch', async () => {
    const { call, workspace, allocate } = setup();
    const workspaceId = await allocate();
    for (let i = 0; i < 8191; i++) await call(execute(workspaceId));
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => call(execute(workspaceId))));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(workspace.run).toHaveBeenCalledTimes(8192);
  });

  it('keeps an unconfirmed allocation isolated across owners when recording quarantine fails', async () => {
    const { root, workspace, call, host, allocate } = setup();
    const workspaceId = await allocate({ projectRoot: 'project' });
    vi.mocked(workspace.run).mockRejectedValueOnce(new Error('DEVICE_SHARE_TERMINATION_UNCONFIRMED'));
    const write = vi.spyOn(atomicFile, 'atomicWriteFileSync').mockImplementationOnce(() => { throw new Error('ENOSPC'); });
    try {
      const pending = call(execute(workspaceId));
      host.close();
      await expect(pending).rejects.toThrow('ENOSPC');
    } finally {
      write.mockRestore();
    }
    const restored = new DeviceShareHost(root, workspace, () => true);
    await expect(restored.handle(guest, execute(workspaceId))).rejects.toThrow('DEVICE_SHARE_DENIED');
    await expect(restored.handle(guest, { op: 'release', workspaceId })).rejects.toThrow('DEVICE_SHARE_DENIED');
    expect(workspace.run).toHaveBeenCalledOnce();
  });

  it('blocks a returning owner until the old command settles and rejects redelivery of its unknown result', async () => {
    const { root, workspace, host, allocate, call } = setup();
    const workspaceId = await allocate({ projectRoot: 'project' });
    const other = await allocate({ clientId: randomUUID() });
    const request = { ...execute(workspaceId, mutations[0]), approved: true };
    let finish!: (value: { text: string }) => void;
    vi.mocked(workspace.run).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = call(request);
    host.close();
    const restored = new DeviceShareHost(root, workspace, () => true);
    await expect(restored.handle(guest, execute(other))).resolves.toMatchObject({ text: 'output' });
    await expect(restored.handle(guest, execute(workspaceId))).rejects.toThrow('DEVICE_SHARE_DENIED');
    await expect(restored.handle(guest, { op: 'release', workspaceId })).rejects.toThrow('DEVICE_SHARE_DENIED');
    finish({ text: 'late' });
    await expect(pending).rejects.toThrow();
    await expect(restored.handle(guest, request)).rejects.toThrow('DEVICE_SHARE_DENIED');
    await expect(restored.handle(guest, execute(workspaceId))).resolves.toMatchObject({ text: 'output' });
    expect(workspace.run).toHaveBeenCalledTimes(3);
  });

  it('aborts sibling commands when a process tree cannot be confirmed stopped', async () => {
    const { workspace, call, allocate } = setup();
    const workspaceId = await allocate();
    let finish!: (value: { text: string }) => void;
    vi.mocked(workspace.run).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockRejectedValueOnce(new Error('DEVICE_SHARE_TERMINATION_UNCONFIRMED'));
    const pending = call(execute(workspaceId));
    await expect(call({ ...execute(workspaceId, mutations[0]), approved: true })).rejects.toThrow('TERMINATION_UNCONFIRMED');
    finish({ text: 'late' });
    await expect(pending).rejects.toThrow();
    expect(vi.mocked(workspace.run).mock.calls[0][3].aborted).toBe(true);
  });

  it('rejects redelivery after a long command outlives the request cache and loses its reply', async () => {
    const { root, host, workspace, call, allocate } = setup();
    const workspaceId = await allocate();
    const request = { ...execute(workspaceId, mutations[0]), approved: true };
    vi.useFakeTimers();
    try {
      vi.mocked(workspace.run).mockImplementationOnce(async () => {
        vi.advanceTimersByTime(11 * 60_000);
        host.close();
        return { text: 'late' };
      });
      await expect(call(request)).rejects.toThrow('DEVICE_SHARE_DENIED');
      const restored = new DeviceShareHost(root, workspace, () => true);
      await expect(restored.handle(guest, request)).rejects.toThrow('DEVICE_SHARE_DENIED');
      expect(workspace.run).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an unconfirmed process tree quarantined through revoke and restart', async () => {
    const { host, call, allocate, workspace, root } = setup();
    const workspaceId = await allocate({ useWorktree: true, projectRoot: 'project' });
    workspace.release = vi.fn(async () => undefined);
    vi.mocked(workspace.run).mockImplementationOnce(async () => {
      host.update('share', null);
      await host.cleanupRevoked('share');
      throw new Error('DEVICE_SHARE_TERMINATION_UNCONFIRMED');
    });
    await expect(call({ ...execute(workspaceId, mutations[0]), approved: true })).rejects.toThrow('TERMINATION_UNCONFIRMED');
    await host.cleanupRevoked('share');
    const restored = new DeviceShareHost(root, workspace, () => true);
    restored.update('share', policy);
    await expect(restored.handle(guest, { op: 'release', workspaceId })).rejects.toThrow();
    await expect(restored.handle(guest, execute(workspaceId))).rejects.toThrow();
    restored.update('share', null);
    await restored.cleanupRevoked('share');
    expect(workspace.release).not.toHaveBeenCalled();
  });

  it('invalidates old work across a rapid account round trip and preserves only the original allocation', async () => {
    const { host, root, workspace, call, allocate } = setup();
    const workspaceId = await allocate();
    const pending = call(execute(workspaceId));
    host.close();
    const restored = new DeviceShareHost(root, workspace, () => true);
    await expect(pending).rejects.toThrow();
    await expect(call(execute(workspaceId))).rejects.toThrow();
    expect(() => host.update('share', null)).toThrow();
    await expect(restored.handle(guest, execute(workspaceId))).resolves.toMatchObject({ text: 'output' });
    restored.update('share', null);
    await expect(new DeviceShareHost(root, workspace, () => true).handle(guest, prepare)).rejects.toThrow();
  });

  it('reads bounded project data from the selected non-Git root and excludes linked and personal files', async () => {
    const base = setup().root;
    const projectRoot = join(base, 'project');
    const workingDir = join(projectRoot, 'task');
    const skills = join(projectRoot, '.agents', 'skills');
    mkdirSync(workingDir, { recursive: true });
    mkdirSync(join(skills, 'guide'), { recursive: true });
    writeFileSync(join(base, 'AGENTS.md'), 'private');
    writeFileSync(join(base, 'SKILL.md'), 'private');
    symlinkSync(base, join(skills, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    writeFileSync(join(projectRoot, 'AGENTS.md'), 'root');
    writeFileSync(join(workingDir, 'AGENTS.md'), '@../../AGENTS.md');
    writeFileSync(join(skills, 'guide', 'SKILL.md'), 'guide');
    writeFileSync(join(skills, 'guide', 'run.sh'), 'private');
    const host = new DeviceShareHost(join(base, 'state'), deviceShareWorkspace, () => true);
    host.update('share', { ...policy, directories: [projectRoot, base] });
    const input = { ...prepare, workingDir, projectRoot, permissionMode: 'plan' };
    await expect(host.handle(guest, { ...input, workingDir: join(skills, 'escape') })).rejects.toThrow();
    const row = await host.handle(guest, input);
    if (!('workspaceId' in row)) throw Error('missing allocation');
    const request = { op: 'context', workspaceId: row.workspaceId };
    await expect(host.handle(guest, request)).resolves.toEqual({ isGitRepo: false, canRequestWrite: true, documents: [
      { source: 'AGENTS.md', text: 'root' }, { source: join('task', 'AGENTS.md'), text: '@../../AGENTS.md' },
      { source: join('.agents', 'skills', 'guide', 'SKILL.md'), text: 'guide' },
    ] });
    writeFileSync(join(workingDir, '.git'), 'gitdir: /outside');
    await expect(host.handle(guest, request)).resolves.toEqual({ isGitRepo: true, canRequestWrite: true,
      documents: [{ source: join('task', 'AGENTS.md'), text: '@../../AGENTS.md' }] });
    host.update('share', { ...policy, directories: [base] });
    await expect(host.handle(guest, request)).rejects.toThrow();
  });

  it('persists a reusable workspace without conversation contents, and isolates every membership', async () => {
    const { call, root, workspace, allocate } = setup();
    const workspaceId = await allocate();
    expect(await allocate()).toBe(workspaceId);
    expect(workspace.open).toHaveBeenCalledTimes(1);
    const host = new DeviceShareHost(root, workspace, () => true);
    expect(await host.handle(guest, execute(workspaceId))).toEqual({ text: 'output' });
    for (const change of [{ guestSubject: 'other' }, { memberId: 'other' }, { memberVersion: 2 }, { isCurrent: () => false }]) {
      await expect(host.handle({ ...guest, ...change }, execute(workspaceId))).rejects.toThrow();
    }
    await expect(call({ ...prepare, shareId: 'other' })).rejects.toThrow();
    await expect(call({ ...prepare, message: 'secret' })).rejects.toThrow();
    await expect(call({ ...prepare, permissionMode: 'plan' })).rejects.toThrow();
    for (const op of ['task', 'tasks', 'send', 'revoke', 'list']) await expect(call({ op })).rejects.toThrow();
    const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(item => item.endsWith('.json'));
    expect(files).toHaveLength(2);
    for (const item of files) expect(readFileSync(join(root, item), 'utf8')).not.toMatch(/output|secret|messages|command/);
  });

  it('requires a fresh explicit ask after plan and enforces a changed ceiling', async () => {
    const { host, allocate, call, workspace } = setup();
    const id = await allocate({ permissionMode: 'plan', projectRoot: 'project' });
    const action = mutations[0];
    await expect(call({ ...execute(id, action), approved: true })).rejects.toThrow();
    await expect(call({ ...execute(id, action), requestedMode: 'ask' })).rejects.toThrow();
    const request = () => ({ ...execute(id, action), requestedMode: 'ask', approved: true });
    await call(request());
    host.update('share', { ...policy, maxPermissionMode: 'plan' });
    await expect(call(request())).rejects.toThrow();
    expect(workspace.run).toHaveBeenCalledOnce();
  });

  it('checks policy on preparation, execution and after a downgrade', async () => {
    const { allocate, call, host, workspace } = setup();
    await expect(allocate({ permissionMode: 'bypassPermissions' })).rejects.toThrow();
    await expect(allocate({ permissionMode: 'plan', useWorktree: true })).rejects.toThrow();
    const workspaceId = await allocate({ permissionMode: 'plan' });
    for (const action of mutations) await expect(call({ ...execute(workspaceId, action), approved: true })).rejects.toThrow();
    expect(workspace.run).not.toHaveBeenCalled();
    expect(await call(execute(workspaceId))).toEqual({ text: 'output' });
    host.update('share', { ...policy, worktree: 'required' });
    await expect(allocate()).rejects.toThrow();
    const tree = await allocate({ useWorktree: true, clientId: randomUUID() });
    host.update('share', { ...policy, maxPermissionMode: 'plan' });
    await expect(call(execute(tree))).rejects.toThrow();
  });

  it('requires approval for each mutation and rejects duplicate deliveries', async () => {
    const { call, workspace, allocate } = setup();
    expect(await call({ op: 'describe' })).toMatchObject({ shellTimeout: true });
    const workspaceId = await allocate();
    await expect(call({ ...execute(workspaceId, { kind: 'shell', command: 'pwd', timeout: -1 }), approved: true })).rejects.toThrow();
    for (const action of mutations) {
      const request = execute(workspaceId, action);
      await expect(call(request)).rejects.toThrow();
      expect(await call({ ...request, approved: true })).toEqual({ text: 'output' });
      await expect(call({ ...request, approved: true })).rejects.toThrow();
    }
    expect(workspace.run).toHaveBeenCalledTimes(mutations.length);
  });

  it('keeps an authorized command running while a directory is added', async () => {
    const { call, workspace, host, allocate } = setup();
    const workspaceId = await allocate();
    workspace.run = async (_dir, _action, _root, signal) => {
      host.update('share', { ...policy, directories: [...policy.directories, 'another'] });
      signal.throwIfAborted();
      return { text: 'finished' };
    };
    await expect(call(execute(workspaceId))).resolves.toMatchObject({ text: 'finished' });
  });

  it.each(['revoke', 'cancel', 'downgrade'])('retains the %s decision even on late completion', async change => {
    const { call, workspace, host, allocate } = setup();
    let finish!: (value: { text: string }) => void;
    let signal!: AbortSignal;
    workspace.run = (_dir, _action, _root, current) => {
      signal = current;
      return new Promise(resolve => { finish = resolve; });
    };
    const workspaceId = await allocate();
    const request = execute(workspaceId);
    const pending = call(request);
    expect(host.running('share')).toBe(1);
    if (change === 'cancel') await call({ op: 'cancel', workspaceId, requestId: request.requestId });
    else host.update('share', change === 'revoke' ? null : { ...policy, maxPermissionMode: 'plan' });
    expect(signal.aborted).toBe(true);
    finish({ text: 'late' });
    await expect(pending).rejects.toThrow();
    expect(host.running('share')).toBe(0);
    if (change === 'revoke') {
      await expect(call(prepare)).rejects.toThrow();
      expect(host.policy('share')).toBeUndefined();
    }
  });

  it.each([false, true])('uses only the prepared child root for overlapping grants, worktree=%s', async useWorktree => {
    const { host, workspace, allocate, call } = setup();
    const parent = '/project';
    const child = '/project/nested';
    const cwd = useWorktree ? child + '/.worktrees/task' : child;
    host.update('share', { ...policy, directories: [parent, child] });
    workspace.open = async () => ({ cwd });
    const workspaceId = await allocate({ workingDir: child, useWorktree });
    const shell = { kind: 'shell', cwd: cwd + '/sub', command: 'pwd', timeout: 0.5 } as const;
    await call({ ...execute(workspaceId, shell), approved: true });
    await call(execute(workspaceId));
    expect(workspace.run).toHaveBeenCalledWith(cwd, shell, child, expect.any(AbortSignal), false);
    expect(workspace.run).toHaveBeenCalledWith(cwd, read, child, expect.any(AbortSignal), false);
    const args = isolatedArguments(child, shell.cwd, false, 'sh', []);
    expect(args.slice(args.indexOf('--bind'), args.indexOf('--bind') + 5)).toEqual(['--bind', child, child, '--chdir', shell.cwd]);
    expect(args).not.toContain(parent);
    expect(() => isolatedArguments(child, parent, false, 'sh', [])).toThrow();
  });
  it('confines Linux commands to one explicit namespace mount and refuses paths outside it', () => {
    const args = isolatedArguments('/project', '/project/sub', true, 'head', ['--', 'file']);
    expect(args).toContain('--unshare-all');
    expect(args).not.toContain('--bind');
    expect(args.slice(-4)).toEqual(['--', 'head', '--', 'file']);
    expect(() => isolatedArguments('/project', '/project-other', false, 'sh', [])).toThrow();
  });
  it('enforces read-only roots at allocation, on each read and after directory removal', async () => {
    const { root } = setup();
    const base = join(root, 'project');
    const outside = join(root, 'project-other');
    mkdirSync(base);
    mkdirSync(outside);
    writeFileSync(join(base, 'inside'), 'allowed');
    writeFileSync(join(outside, 'outside'), 'private');
    symlinkSync(outside, join(base, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    const host = new DeviceShareHost(join(root, 'state'), deviceShareWorkspace, () => true);
    const grant: DeviceSharePolicy = { ...policy, directories: [base], maxPermissionMode: 'plan' };
    host.update('share', grant);
    const input = { ...prepare, permissionMode: 'plan', workingDir: base };
    await expect(host.handle(guest, { ...input, workingDir: outside })).rejects.toThrow();
    const prepared = await host.handle(guest, input);
    if (!('workspaceId' in prepared) || !prepared.workspaceId) throw new Error('missing workspace');
    const id = prepared.workspaceId;
    const run = (action: DeviceShareAction) => host.handle(guest, execute(id, action));
    await expect(run({ kind: 'read', path: 'inside' })).resolves.toMatchObject({ text: 'allowed' });
    for (const kind of ['list', 'read', 'stat'] as const) {
      for (const dir of [outside, '../project-other', 'link']) {
        await expect(run({ kind, path: kind === 'list' ? dir : join(dir, 'outside') })).rejects.toThrow();
      }
    }
    host.update('share', { ...grant, directories: [outside] });
    await expect(run({ kind: 'read', path: 'inside' })).rejects.toThrow();
  });

  it.each([false, true])('keeps the selected Git prefix across prepare and restart with a colliding sibling=%s', async sibling => {
    const base = setup().root;
    const repo = mkdtempSync(join(base, 'repo-'));
    const projectRoot = join(repo, 'selected [1]');
    const workingDir = join(projectRoot, 'task');
    mkdirSync(workingDir, { recursive: true });
    writeFileSync(join(repo, 'AGENTS.md'), 'outside');
    writeFileSync(join(repo, 'CLAUDE.md'), 'outside');
    const skill = join(repo, '.agents', 'skills', 'private');
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, 'SKILL.md'), 'outside');
    writeFileSync(join(projectRoot, 'AGENTS.md'), 'selected');
    writeFileSync(join(workingDir, 'file'), 'right');
    if (sibling) {
      mkdirSync(join(repo, 'task'));
      writeFileSync(join(repo, 'task', 'file'), 'wrong');
    }
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
    git('init', '--quiet', '--initial-branch=main');
    git('add', '.');
    git('-c', 'user.name=Cindy', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'fixture');
    const create = () => new DeviceShareHost(join(base, 'state'), deviceShareWorkspace, () => true);
    const host = create();
    host.update('share', { ...policy, directories: [projectRoot] });
    const input = { ...prepare, workingDir, projectRoot, useWorktree: true };
    const original = await host.handle(guest, { ...input, clientId: randomUUID(), useWorktree: false });
    if (!('workspaceId' in original)) throw Error('missing original');
    const documents = [{ source: 'AGENTS.md', text: 'selected' }];
    await expect(host.handle(guest, { op: 'context', workspaceId: original.workspaceId })).resolves.toMatchObject({
      isGitRepo: process.platform !== 'linux', documents,
    });
    if (process.platform === 'linux') {
      await expect(host.handle(guest, input)).rejects.toThrow();
      expect(git('worktree', 'list', '--porcelain')).not.toContain('cindy/shared-');
      return;
    }
    const row = await host.handle(guest, input);
    if (!('workingDir' in row) || !row.projectRoot) throw Error('missing project');
    expect(readFileSync(join(row.workingDir, 'file'), 'utf8')).toBe('right');
    expect(row.workingDir).toBe(join(row.projectRoot, 'task'));
    expect(row.projectRoot.endsWith(join(row.workspaceId, 'selected [1]'))).toBe(true);
    expect(git('status', '--porcelain')).toBe('');
    const restored = create();
    await expect(restored.handle(guest, input)).resolves.toEqual(row);
    await expect(restored.handle(guest, { op: 'context', workspaceId: row.workspaceId })).resolves.toMatchObject({
      isGitRepo: true, documents,
    });
    await expect(restored.handle(guest, { op: 'release', workspaceId: row.workspaceId })).resolves.toEqual({ released: true });
    expect(git('worktree', 'list', '--porcelain')).not.toContain(row.workspaceId);
  });

  it.each([0, 1])('protects a worktree after native shell exit %i without blocking normal reads', async exitCode => {
    const { host, call, allocate, workspace, root } = setup();
    const workspaceId = await allocate({ useWorktree: true, projectRoot: 'project' });
    workspace.release = vi.fn(async () => undefined);
    const release = { op: 'release', workspaceId };
    vi.mocked(workspace.run).mockImplementationOnce(async () => {
      await expect(new DeviceShareHost(root, workspace, () => true).handle(guest, release)).rejects.toThrow();
      return { text: 'done', exitCode };
    });
    await expect(call({ ...execute(workspaceId, { kind: 'shell', command: 'run' }), approved: true }))
      .resolves.toEqual({ text: 'done', exitCode });
    await expect(call(execute(workspaceId))).resolves.toEqual({ text: 'output' });
    await expect(call(release)).rejects.toThrow();
    host.update('share', null);
    await host.cleanupRevoked('share');
    const restored = new DeviceShareHost(root, workspace, () => true);
    restored.update('share', policy);
    await expect(restored.handle(guest, release)).rejects.toThrow();
    expect(workspace.release).not.toHaveBeenCalled();
  });

  it.each(['denied', 'isolated'])('allows cleanup when shell descendants cannot survive (%s)', async mode => {
    const { call, allocate, workspace } = setup();
    const workspaceId = await allocate({ useWorktree: true, projectRoot: 'project' });
    workspace.release = vi.fn(async () => undefined);
    const request = execute(workspaceId, { kind: 'shell', command: 'run' });
    if (mode === 'isolated') {
      Object.assign(workspace, { isolatesShellDescendants: true });
      await expect(call({ ...request, approved: true })).resolves.toEqual({ text: 'output' });
    } else {
      await expect(call(request)).rejects.toThrow();
      expect(workspace.run).not.toHaveBeenCalled();
    }
    await expect(call({ op: 'release', workspaceId })).resolves.toEqual({ released: true });
    expect(workspace.release).toHaveBeenCalledOnce();
  });

  it('opens an independent branch from the actual Git worktree without changing the original checkout', async () => {
    const root = mkdtempSync(join(setup().root, 'repo-'));
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
    git(root, 'init', '--quiet', '--initial-branch=main');
    git(root, '-c', 'user.name=Cindy', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
      'commit', '--quiet', '--allow-empty', '-m', 'fixture');
    const id = 'a'.repeat(64);
    const untracked = join(root, 'untracked');
    mkdirSync(untracked);
    await expect(deviceShareWorkspace.open(untracked, id, { ...policy, directories: [root] },
      new AbortController().signal, root)).rejects.toThrow();
    const { cwd } = await deviceShareWorkspace.open(root, id, { ...policy, directories: [root] }, new AbortController().signal);
    expect(git(cwd, 'branch', '--show-current')).toBe('cindy/shared-' + id);
    expect(git(root, 'branch', '--show-current')).toBe('main');
    expect(git(root, 'status', '--porcelain')).toBe('');
    const keep = join(cwd, 'untracked.txt');
    writeFileSync(keep, 'keep');
    await expect(deviceShareWorkspace.release!(root, id, new AbortController().signal)).rejects.toThrow();
    expect(readFileSync(keep, 'utf8')).toBe('keep');
    rmSync(keep);
    await deviceShareWorkspace.release!(root, id, new AbortController().signal);
    expect(git(root, 'worktree', 'list', '--porcelain')).not.toContain(id);
    expect(git(root, 'branch', '--list')).toContain('cindy/shared-' + id);
  });
  it('prefers installed PowerShell 7 and only falls back to the system shell before launch', async () => {
    const { root } = setup();
    const env = { ProgramFiles: join(root, 'Program Files'), SystemRoot: join(root, 'Windows'), PATH: root };
    const system = join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0');
    const core = join(env.ProgramFiles, 'PowerShell', '7');
    mkdirSync(system, { recursive: true });
    mkdirSync(core, { recursive: true });
    writeFileSync(join(root, 'powershell.exe'), '');
    expect(await resolveInstalledPowerShell(env)).toBeNull();
    writeFileSync(join(system, 'powershell.exe'), '');
    expect(await resolveInstalledPowerShell(env)).toBe(realpathSync.native(join(system, 'powershell.exe')));
    writeFileSync(join(core, 'pwsh.exe'), '');
    expect(await resolveInstalledPowerShell(env)).toBe(realpathSync.native(join(core, 'pwsh.exe')));
    expect(await resolveInstalledPowerShell({ ...env, ProgramFiles: 'relative' })).toBe(realpathSync.native(join(system, 'powershell.exe')));
  });

  it('terminates the foreground command tree on timeout and keeps the partial output', async () => {
    const { root } = setup();
    const command = process.platform === 'win32'
      ? '& "' + process.execPath + '" -e "console.log(process.pid); setTimeout(() => {}, 30000)"'
      : 'sleep 30 & echo $!; wait';
    const result = await deviceShareWorkspace.run(root, { kind: 'shell', command, timeout: 1.5 }, root, new AbortController().signal);
    expect(result).toEqual({ text: expect.stringMatching(/^\d+\s*$/), timedOut: true });
    if (process.platform === 'win32') expect(() => process.kill(Number(result.text), 0)).toThrow();
  });
  it('runs a command to completion with no input in the shared workspace', async () => {
    const { root } = setup();
    const command = process.platform === 'win32'
      ? 'if ([Console]::In.ReadToEnd().Length -ne 0) { exit 1 }; echo shared-workspace; $PSVersionTable.PSEdition'
      : 'if read -r line; then exit 1; fi; echo shared-workspace';
    const output = await deviceShareWorkspace.run(root, { kind: 'shell', command, timeout: 15 }, root, new AbortController().signal);
    expect(output).toEqual({ exitCode: 0, text: expect.stringContaining('shared-workspace') });
    if (process.platform === 'win32') {
      const shell = await resolveInstalledPowerShell();
      expect(output.text.trim().split(/\r?\n/)).toEqual(['shared-workspace', shell?.endsWith('pwsh.exe') ? 'Core' : 'Desktop']);
    }
  });

  it('runs a command to completion in a shared subdirectory', async () => {
    const { root } = setup();
    const cwd = join(root, 'folder');
    mkdirSync(cwd);
    const action = { kind: 'shell', cwd, command: 'pwd', timeout: 15 } as const;
    const shell = await deviceShareWorkspace.run(root, action, root, new AbortController().signal);
    expect(shell).toEqual({ exitCode: 0, text: expect.stringContaining('folder') });
  });

  it('runs native filesystem operations, handles literal replacements and rejects oversized edits', async () => {
    const { root } = setup();
    const p = { ...policy, directories: [root] };
    const signal = new AbortController().signal;
    const { cwd } = await deviceShareWorkspace.open(root, null, p, signal);
    const run = (action: DeviceShareAction) => deviceShareWorkspace.run(cwd, action, root, signal);
    await run({ kind: 'mkdir', path: 'folder' });
    writeFileSync(join(cwd, 'large.txt'), 'first\n' + 'x'.repeat(600000) + '\nlast\n');
    expect((await run({ kind: 'read', path: 'large.txt', limit: 1 })).text).toBe('first');
    expect((await run({ kind: 'read', path: 'large.txt', offset: 3, limit: 1 })).text).toBe('last');
    await expect(run({ kind: 'read', path: 'large.txt', offset: 2, limit: 1 })).rejects.toThrow();
    await expect(run({ kind: 'read', path: 'large.txt' })).rejects.toThrow();
    await expect(run({ kind: 'edit', path: 'large.txt', oldText: 'first', newText: 'changed', replaceAll: false })).rejects.toThrow();
    expect(readFileSync(join(cwd, 'large.txt'), 'utf8')).toBe('first\n' + 'x'.repeat(600000) + '\nlast\n');
    const path = 'folder/sample.txt';
    await run({ kind: 'write', path, content: 'alpha alpha' });
    expect(await run({ kind: 'read', path })).toEqual({ text: 'alpha alpha' });
    const edit = { kind: 'edit', path, oldText: 'alpha', newText: '$& 文件', replaceAll: false } as const;
    await expect(run(edit)).rejects.toThrow();
    await run({ ...edit, replaceAll: true });
    expect((await run({ kind: 'read', path })).text).toBe('$& 文件 $& 文件');
    expect(JSON.parse((await run({ kind: 'list', path: 'folder' })).text)).toEqual([{ name: 'sample.txt', type: 'file' }]);
    expect(JSON.parse((await run({ kind: 'stat', path })).text)).toMatchObject({ type: 'file', size: Buffer.byteLength('$& 文件 $& 文件') });
    await expect(run({ ...edit, oldText: '$&', newText: 'x'.repeat(300000), replaceAll: true })).rejects.toThrow();
    writeFileSync(join(root, 'large'), Buffer.alloc(524289));
    await expect(run({ kind: 'read', path: 'large' })).rejects.toThrow();
  });
});
