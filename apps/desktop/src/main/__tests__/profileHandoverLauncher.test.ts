import { exitRebootError, profileWitnessScope } from '../profileHandoverRecoveryCore';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { acquireHostAdmission, AdmissionError, isHostProfileAdopted, type HandoverGate } from '@cindy/maker-core/handover-gate';
import {
  publishWindowsTransportClose, cutoverProof, cutoverScope, cutoverSocket, proofMatches, recordedCutoverScope, recordedFileIdentity, retirementFileIdentity, retireDesktopTransports,
} from '../host-cutover-launch';
import { linuxCutoverPaths, publishLinuxRecord, publishLinuxRetirement, readLinuxCutover } from '../linuxCutoverBinding';
import { recoveryMessage } from '../profileHandoverRecovery';
import { readSchemaMigrationBootIdentity } from '../localDb/schemaMigrationBootIdentity';
import {
  acquireManagedLock, consumeStaleMacLoginSessionNotice, createProfileHandoverLauncher,
  hasStaleMacLoginSessionNotice, managedBinding, managedRoute, readManagedReceipt,
  validateManagedServe, runManagedCoordinator, waitForRetiringDesktop, type ProfileHandoverPorts,
} from '../profileHandoverLauncher';

const alias = vi.hoisted(() => ({ raw: '', actual: '' }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  function redirect<T extends (...args: never[]) => unknown>(fn: T) {
    return new Proxy(fn, { apply(target, self, args) {
      const path = args[0];
      if (alias.raw && typeof path === 'string' && (path === alias.raw || path.startsWith(alias.raw + '/')))
        args[0] = alias.actual + path.slice(alias.raw.length);
      return Reflect.apply(target, self, args);
    } });
  }
  return { ...fs, lstatSync: redirect(fs.lstatSync), realpathSync: new Proxy(fs.realpathSync, {
    get(target, key) { return key === 'native' ? redirect(target.native) : Reflect.get(target, key); },
  }) };
});

const dispose: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  alias.raw = alias.actual = '';
  vi.useRealTimers();
  for (const close of dispose.splice(0).reverse()) await close();
});

async function fixture(platform: 'darwin' | 'win32' | 'linux' = 'darwin') {
  const appData = realpathSync.native(mkdtempSync(join(tmpdir(), 'handover-')));
  const region = platform === 'linux' ? 'cn' : 'global';
  const paths = linuxCutoverPaths(appData, region);
  const { source } = paths;
  const target = platform === 'linux' ? paths.target : source;
  const file = join(source, 'handover-reboot.sqlite');
  const registry = join(source, '.dev-instances');
  mkdirSync(registry, { recursive: true, mode: 0o700 });
  dispose.push(async () => {
    if (platform === 'linux') chmodSync(registry, 0o700);
    await rm(appData, { recursive: true, force: true });
  });
  const bootPrefix = platform === 'win32' ? 'win32:v2:' : platform + ':';
  const boot = process.platform === 'darwin' && platform === 'darwin'
    ? (await readSchemaMigrationBootIdentity())! : bootPrefix + randomUUID();
  const owner = { dataOwnerId: 'test-owner' as string | null, generation: 9 };
  const context = { windowsEnabled: platform === 'win32', appData, packaged: true, managed: true, platform: platform as NodeJS.Platform,
    version: '1.2.3', region, source, boot, machine: 'a'.repeat(64) } as const;
  const state = { ...context, version: String(context.version), host: 'absent' as ReturnType<ProfileHandoverPorts['hostState']>,
    locked: true, singleton: true, badProof: false, sealed: true, elapsed: 0, responding: () => {} };
  const endpoint = { instanceId: randomUUID(), pid: process.pid, baseUrl: 'http://127.0.0.1:3456' };
  const events: string[] = [];
  const checkpoint = join(appData, 'supervisor');
  const reboot = () => { state.boot = bootPrefix + randomUUID(); };
  const readMacReceipt = (path: string) => readManagedReceipt(path, platform === 'win32');
  async function proof() {
    if (platform === 'win32') {
      const alive = new AbortController();
      const assertCurrent = () => { alive.signal.throwIfAborted(); expect(state.locked).toBe(true); };
      const started = Date.now() - 1000;
      const probes = {
        boot: async () => ({ boot: state.boot, machine: context.machine }),
        async acquire() {
          return { singletonPid: 77, signal: alive.signal, assertCurrent, async release() { alive.abort(); } };
        },
        async inspect() { return { started, singleton: '123', bootType: 0, writers: [] }; },
      };
      const { captureWindowsStartup, openWindowsCutover } = await vi.importActual<{
        captureWindowsStartup(root: string, ports: typeof probes): Promise<unknown>;
        openWindowsCutover(root: string, snapshot: unknown, monitor: () => unknown): Promise<{
          release(): Promise<void>; cutover: Pick<HandoverGate, 'verifyRetirement' | 'sealRetirement'>;
        }>;
      }>('../../../../host/src/agent/windows-production-cutover');
      const win = await openWindowsCutover(source, await captureWindowsStartup(source, probes),
        () => ({ assertCurrent, signal: alive.signal, close() { alive.abort(); } }));
      dispose.push(win.release);
      return win.cutover;
    }
    const { openRebootWitness } = await vi.importActual<{ openRebootWitness(path: string): { close(): void } }>(
      '../../../../host/src/agent/reboot-witness');
    const witness = openRebootWitness(source);
    dispose.push(() => witness.close());
    const input = { target: source, witness,
      readBoot: async () => ({ machine: context.machine, boot: state.boot }),
      barrier: {
        assertCurrent() { expect(state.locked).toBe(true); },
        observedTreeExited: async () => false,
        writers: async () => ({ complete: true, pids: [] }),
        assertRebootWindowCovered() { expect(state.boot).not.toBe(boot); },
        transports: async () => ({ telegram: 'closed', discord: 'unused', feishu: 'closed' }),
      },
    };
    const { prepareRetirementCutover } = await vi.importActual<{
      prepareRetirementCutover(options: typeof input): Promise<Pick<HandoverGate, 'verifyRetirement' | 'sealRetirement'>>;
    }>('../../../../host/src/agent/retirement-coordinator');
    return prepareRetirementCutover(input);
  }
  const liveHandles: Array<() => void | Promise<void>> = [];
  const ports: ProfileHandoverPorts = {
    current: () => ({ ...context, version: state.version, boot: state.boot, platform: state.platform }),
    owner: () => owner,
    holdsDesktopSingleton: () => state.singleton,
    now: () => state.elapsed,
    lock: async () => ({
      assertCurrent() { if (!state.locked) throw new Error(source); },
      release() { events.push('unlock'); },
    }),
    async forward() { events.push('transfer'); },
    async retire(plan, account, signal) {
      events.push('retire');
      const close = async () => { signal.throwIfAborted(); events.push('closed'); };
      if (platform === 'linux') {
        await close();
        publishLinuxRetirement(paths, plan.source, boot, account.dataOwnerId!, account.generation);
      } else if (platform === 'win32') {
        await close();
        publishWindowsTransportClose(source, boot, account.dataOwnerId!, account.generation, () => signal.throwIfAborted());
      } else if (process.platform === 'darwin') {
        await retireDesktopTransports(source, ports.owner, ports.holdsDesktopSingleton, close);
      } else {
        await close();
        writeFileSync(file, '', { mode: 0o600 });
        const db = new DatabaseSync(file);
        try {
          db.exec('CREATE TABLE transport_close(id,boot,scope,identity,owner,generation)');
          db.prepare('INSERT INTO transport_close VALUES(?,?,?,?,?,?)').run(randomBytes(24).toString('hex'),
            boot, recordedCutoverScope(source), recordedFileIdentity(file), account.dataOwnerId!, account.generation);
        } finally { db.close(); }
      }
    },
    waitForDesktopExit: async () => { state.singleton = false; events.push('exited'); },
    readMacReceipt,
    async preflight(plan) {
      events.push('preflight');
      expect(plan.target).toBe(source);
      expect(state.singleton).toBe(false);
      const gate = await proof();
      try { await gate.verifyRetirement(source); } catch (error) {
        if (!(error instanceof AdmissionError)) throw error;
        const { transport, reboot: row } = readMacReceipt(file);
        return { code: error.code, receipt: transport.id, fingerprint: row!.fingerprint };
      }
      throw new Error('unexpected admission');
    },
    load: () => lstatSync(checkpoint, { throwIfNoEntry: false }) ? JSON.parse(readFileSync(checkpoint, 'utf8')) : null,
    async publishOutsideProfile(_, record) {
      events.push(record.started ? 'claimed' : 'saved');
      await writeFile(checkpoint, JSON.stringify(record), { flush: true });
    },
    hostState: () => state.host,
    async start(plan) {
      events.push('start');
      expect(plan.target).toBe(target);
      expect(plan.argument).toBe('--handover-to-host');
      const mac = platform !== 'linux' ? await proof() : undefined;
      const lease = await acquireHostAdmission(target, {
        async verifyRetirement(profile) {
          if (mac) await mac.verifyRetirement(profile);
          else expect(readLinuxCutover(paths).boot).not.toBe(state.boot);
        },
        async fenceDatabases(profile) { expect(profile).toBe(target); },
        sealRetirement() {
          if (mac) return mac.sealRetirement?.();
          if (!state.sealed) return;
          const record = join(paths.receipt, 'registry');
          mkdirSync(record, { mode: 0o700 });
          chmodSync(registry, 0o500);
          publishLinuxRecord(join(record, 'sealed'), { receipt: readLinuxCutover(paths).id,
            ctime: String(lstatSync(registry, { bigint: true }).ctimeNs) });
        },
      }, true);
      let released = false;
      const releaseLease = () => {
        if (released) return;
        released = true;
        lease.release();
      };
      dispose.push(releaseLease);
      liveHandles.push(releaseLease);
      const token = randomUUID();
      const scope = cutoverScope(target);
      await writeFile(join(target, 'host-api-token'), token);
      await writeFile(join(target, 'host-endpoint.json'), JSON.stringify(endpoint));
      const server = createServer((req, res) => {
        lease.admission!.assertCurrent();
        const nonce = String(req.headers['x-cindy-challenge']);
        if (!proofMatches(req.headers['x-cindy-proof'], cutoverProof(token, 'client', scope, endpoint, nonce))) {
          res.writeHead(403).end();
          return;
        }
        events.push('proof');
        state.responding();
        res.writeHead(204, { 'x-cindy-proof': cutoverProof(state.badProof ? 'bad' : token,
          'host', scope, endpoint, nonce) }).end();
      });
      server.listen(cutoverSocket(scope, endpoint.instanceId));
      await once(server, 'listening');
      let closed = false;
      const closeServer = async () => {
        if (closed) return;
        closed = true;
        server.close();
        server.closeAllConnections();
        await once(server, 'close');
      };
      dispose.push(closeServer);
      liveHandles.push(closeServer);
      state.host = 'running';
    },
    waitForAdmission: async () => endpoint,
  };
  const crashHost = async () => {
    for (const stop of liveHandles.splice(0).reverse()) await stop();
    state.host = 'stopped';
  };
  const launch = () => createProfileHandoverLauncher(ports)();
  const prepare = async () => {
    expect(await launch()).toEqual({ stage: 'awaiting_system_reboot' });
    reboot();
  };
  return { state, ports, owner, source, target, file, events, endpoint, launch, prepare, reboot, crashHost };
}

it.skipIf(process.platform === 'win32')('requires durable evidence before prompting and coalesces one reboot into one Host', async () => {
  const f = await fixture();
  expect(await f.launch()).toEqual({ stage: 'awaiting_system_reboot' });
  expect(f.events).toEqual(['retire', 'closed', 'exited', 'preflight', 'saved', 'unlock']);
  expect(isHostProfileAdopted(f.source)).toBe(false);
  expect(await f.launch()).toEqual({ stage: 'awaiting_system_reboot' });
  expect(f.events).not.toContain('start');
  f.reboot();
  const launch = createProfileHandoverLauncher(f.ports);
  const first = launch();
  expect(launch()).toBe(first);
  const success = { stage: 'authenticated', profile: f.source, endpoint: f.endpoint };
  expect(await first).toEqual(success);
  expect(isHostProfileAdopted(f.source)).toBe(true);
  expect(await f.launch()).toEqual(success);
  expect(f.events.filter(x => x === 'start')).toHaveLength(1);
  expect(f.events.filter(x => x === 'proof')).toHaveLength(2);
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('requires the bound Linux target and the registry seal', async () => {
  for (const sealed of [true, false]) {
    const f = await fixture('linux');
    f.state.sealed = sealed;
    await f.prepare();
    expect(f.events).not.toContain('preflight');
    expect(f.target).not.toBe(f.source);
    expect(await f.launch()).toEqual(sealed
      ? { stage: 'authenticated', profile: f.target, endpoint: f.endpoint } : { stage: 'endpoint' });
  }
});

it('rejects unmanaged or unpackaged exits, Windows and missing owner without stopping anything', async () => {
  const f = await fixture();
  const current = f.ports.current();
  for (const change of [{ managed: false }, { packaged: false }, { platform: 'win32' as const }]) {
    f.ports.current = () => ({ ...current, ...change });
    expect(await f.launch()).toEqual({ stage: 'disabled' });
  }
  f.ports.current = () => current;
  f.owner.dataOwnerId = null;
  expect(await f.launch()).toEqual({ stage: 'owner_required' });
  expect(f.events).toEqual(['unlock']);
});

it('cannot select another region or substitute the empty default Host directory', async () => {
  const f = await fixture();
  const current = f.ports.current();
  f.ports.current = () => ({ ...current, region: 'cn' });
  expect(await f.launch()).toEqual({ stage: 'binding' });
  const other = linuxCutoverPaths(current.appData, current.region).target;
  mkdirSync(other, { recursive: true });
  f.ports.current = () => ({ ...current, source: other });
  expect(await f.launch()).toEqual({ stage: 'binding' });
  expect(f.events).toEqual([]);
});

it('forwards another process without taking over its exit or launching another Host', async () => {
  const f = await fixture();
  f.ports.lock = async () => null;
  expect(await f.launch()).toEqual({ stage: 'forwarded' });
  expect(f.events).toEqual(['transfer']);
});

it('aborts a hung exit and rejects a late response at the exact deadline', async () => {
  const f = await fixture();
  vi.useFakeTimers();
  let lifetime: AbortSignal | undefined;
  f.ports.retire = (_, __, signal) => { lifetime = signal; return new Promise(() => {}); };
  const result = f.launch();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await result).toEqual({ stage: 'timeout' });
  expect(lifetime?.aborted).toBe(true);
  f.ports.retire = async () => { f.state.elapsed += 10_000; };
  expect(await f.launch()).toEqual({ stage: 'timeout' });
  expect(f.events).not.toContain('preflight');
});

const posix = it.skipIf(process.platform === 'win32');
posix.each(['owner', 'generation', 'singleton', 'lock', 'path'])('rejects drift during transport shutdown: %s', async change => {
  const f = await fixture();
  const retire = f.ports.retire;
  f.ports.retire = async (...args) => {
    await retire(...args);
    if (change === 'owner') f.owner.dataOwnerId = 'other';
    if (change === 'generation') f.owner.generation++;
    if (change === 'singleton') f.state.singleton = false;
    if (change === 'lock') f.state.locked = false;
    if (change === 'path') { renameSync(f.source, f.source + '-old'); mkdirSync(f.source); }
  };
  expect(await f.launch()).toEqual({ stage: 'retirement' });
  expect(f.events).not.toContain('exited');
});

posix.each(['missing', 'fingerprint', 'scope', 'machine', 'boot', 'code', 'receipt'])('refuses a false reboot prompt: %s', async change => {
  const f = await fixture();
  const preflight = f.ports.preflight;
  f.ports.preflight = async (...args) => {
    const result = await preflight(...args);
    if (change === 'receipt') result.receipt = '0'.repeat(48);
    else if (change === 'code') result.code = 'WRITER_STILL_RUNNING';
    else {
      const db = new DatabaseSync(f.file);
      try {
        const replacement = change === 'boot' ? 'darwin:' + randomUUID() : '0'.repeat(64);
        db.exec(change === 'missing' ? 'DELETE FROM reboot' : 'UPDATE reboot SET ' + change + " = '" + replacement + "'");
      } finally { db.close(); }
    }
    return result;
  };
  expect(await f.launch()).toEqual({ stage: 'witness' });
  expect(f.events).not.toContain('saved');
});

posix('rejects a lost checkpoint and a changed physical source across restart', async () => {
  const f = await fixture();
  const load = f.ports.load;
  f.ports.load = () => null;
  expect(await f.launch()).toEqual({ stage: 'checkpoint' });
  f.ports.load = load;
  f.reboot();
  renameSync(f.source, f.source + '-old');
  mkdirSync(f.source);
  expect(await f.launch()).toEqual({ stage: 'checkpoint' });
  expect(f.events).not.toContain('start');
});

posix('asks for another reboot after the profile changed and starts nothing before it', async () => {
  const f = await fixture();
  await f.prepare();
  await writeFile(join(f.source, 'settings.json'), '{}');
  expect(await f.launch()).toEqual({ stage: 'startup' });
  expect(await f.launch()).toEqual({ stage: 'awaiting_system_reboot' });
  expect(await f.launch()).toEqual({ stage: 'awaiting_system_reboot' });
  expect(f.events.filter(x => x === 'start')).toHaveLength(1);
  f.reboot();
  expect(await f.launch()).toMatchObject({ stage: 'authenticated' });
  expect(f.events.filter(x => x === 'start')).toHaveLength(2);
});

posix.each(['missing', 'scope', 'machine', 'fingerprint'])('never starts from a changed handover record it cannot trust: %s', async change => {
  const f = await fixture();
  await f.prepare();
  const db = new DatabaseSync(f.file);
  try {
    db.exec(change === 'missing' ? 'DELETE FROM reboot'
      : `UPDATE reboot SET ${change} = '${change === 'fingerprint' ? 'none' : 'b'.repeat(64)}', boot = 'darwin:${randomUUID()}'`);
  } finally { db.close(); }
  for (const _ of [1, 2]) {
    expect(await f.launch()).not.toMatchObject({ stage: 'awaiting_system_reboot' });
    f.reboot();
  }
  expect(f.events.filter(x => x === 'start')).toHaveLength(0);
});

posix('starts again without a second reboot once a failed start left nothing running', async () => {
  const f = await fixture();
  await f.prepare();
  const { start } = f.ports;
  f.ports.start = async () => { f.events.push('start'); throw new Error(f.source); };
  expect(await f.launch()).toEqual({ stage: 'startup' });
  f.ports.start = start;
  expect(await f.launch()).toMatchObject({ stage: 'authenticated' });
  expect(f.events.filter(x => x === 'start')).toHaveLength(2);
});

posix.each(['missing', 'pid', 'proof', 'stopped', 'replaced'])('rejects an untrusted or lost endpoint: %s', async change => {
  const f = await fixture();
  await f.prepare();
  const file = join(f.source, 'host-endpoint.json');
  f.ports.waitForAdmission = async () => {
    if (change === 'missing') rmSync(file);
    if (change === 'pid') return { ...f.endpoint, pid: f.endpoint.pid + 1 };
    if (change === 'proof') f.state.badProof = true;
    if (change === 'stopped') f.state.responding = () => { f.state.host = 'stopped'; };
    if (change === 'replaced') f.state.responding = () => writeFileSync(file, '{}');
    return f.endpoint;
  };
  expect(await f.launch()).toEqual({ stage: ['pid', 'missing'].includes(change) ? 'endpoint' : 'authentication' });
});

posix('does not treat a listening service without admission as a migrated profile', async () => {
  const f = await fixture();
  await f.prepare();
  f.state.host = 'running';
  writeFileSync(join(f.source, 'host-endpoint.json'), JSON.stringify(f.endpoint));
  expect(await f.launch()).toEqual({ stage: 'endpoint' });
  expect(f.events).not.toContain('start');
});

posix.each(['darwin', 'win32', 'linux'] as const)('resumes after lost Desktop before preflight, authenticates once and bypasses adopted %s', async platform => {
  const f = await fixture(platform);
  const input = f.ports.current();
  expect(await managedRoute(input)).toBe('retire');
  f.ports.waitForDesktopExit = async () => { throw new Error('interrupted'); };
  expect(await f.launch()).toEqual({ stage: 'exit' });
  expect(f.events).not.toContain('preflight');
  expect(await managedRoute(input)).toBe('coordinate');
  f.state.singleton = false;
  const resume = createProfileHandoverLauncher({ ...f.ports, exited: true });
  expect(await resume()).toEqual({ stage: 'awaiting_system_reboot' });
  const binding = managedBinding(input);
  if (platform !== 'linux') {
    const { transport, reboot } = readManagedReceipt(f.file, platform === 'win32');
    expect(transport.owner).toBe(f.owner.dataOwnerId);
    expect(reboot?.boot).toBe(input.boot);
    expect(lstatSync(f.file, { bigint: true }).nlink).toBe(1n);
  }
  rmSync(join(input.appData, 'supervisor'));
  f.reboot();
  if (platform === 'win32') vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
  const first = resume();
  expect(resume()).toBe(first);
  expect(await first).toMatchObject({ stage: 'authenticated', profile: f.target });
  expect(managedBinding(input)).toBe(binding);
  expect(await managedRoute(input)).toBe('attach');
  expect(await managedRoute(input, 'CLIENT')).toBe('attach');
  expect(f.events.filter(x => x === 'start')).toHaveLength(1);
  expect(f.events.filter(x => x === 'retire')).toHaveLength(1);
  expect(f.events.filter(x => x === 'preflight')).toHaveLength(platform === 'linux' ? 0 : 1);
  rmSync(join(f.target, 'host-endpoint.json'));
  expect(await managedRoute(input)).toBe('coordinate');
  await expect(managedRoute(input, 'CLIENT')).rejects.toThrow(AdmissionError);
});

posix('Windows receipt is single-link, cannot clobber or publish on owner drift and binds the transport digest', async () => {
  const f = await fixture('win32');
  const input = f.ports.current();
  let calls = 0;
  expect(() => publishWindowsTransportClose(f.source, input.boot, 'first', 1, () => {
    if (++calls === 3) throw new Error('changed');
  })).toThrow('changed');
  expect(await managedRoute(input)).toBe('retire');
  expect(await f.launch()).toEqual({ stage: 'awaiting_system_reboot' });
  const original = readFileSync(f.file);
  expect(() => publishWindowsTransportClose(f.source, input.boot, 'second', 2, () => {})).toThrow();
  expect(readFileSync(f.file)).toEqual(original);
  const db = new DatabaseSync(f.file);
  try { db.exec("UPDATE transport_close SET owner='different'"); } finally { db.close(); }
  expect(() => readManagedReceipt(f.file, true)).toThrow();
});

it('publishes the staged Windows receipt itself without PowerShell and never replaces an existing one', () => {
  const appData = realpathSync.native(mkdtempSync(join(tmpdir(), 'handover-publish-')));
  const { source } = linuxCutoverPaths(appData, 'global');
  const file = join(source, 'handover-reboot.sqlite');
  mkdirSync(join(source, '.dev-instances'), { recursive: true, mode: 0o700 });
  vi.stubEnv('SystemRoot', join(appData, 'no-windows-here'));
  dispose.push(() => { vi.unstubAllEnvs(); rmSync(appData, { recursive: true, force: true }); });
  const staged = new Set<bigint>();
  const publish = (owner: string) => publishWindowsTransportClose(source, 'win32:' + randomUUID(), owner, 1, () => {
    for (const name of readdirSync(source))
      if (name.startsWith('.handover-') && !name.endsWith('-journal')) staged.add(lstatSync(join(source, name), { bigint: true }).ino);
  });
  publish('first');
  const published = lstatSync(file, { bigint: true });
  expect([...staged]).toEqual([published.ino]);
  expect(published.nlink).toBe(1n);
  const original = readFileSync(file);
  expect(() => publish('second')).toThrow(expect.objectContaining({ code: 'EEXIST' }));
  expect(staged.size).toBe(2);
  expect(lstatSync(file, { bigint: true }).ino).toBe(published.ino);
  expect(readFileSync(file)).toEqual(original);
  expect(readManagedReceipt(file, true).transport.owner).toBe('first');
  expect(readdirSync(source).sort()).toEqual(['.dev-instances', 'handover-reboot.sqlite']);
});

posix('requires packaged serve plus explicit switch, exact original path, region, version and receipt', async () => {
  const f = await fixture('win32');
  const input = f.ports.current();
  f.ports.waitForDesktopExit = async () => { throw new Error(); };
  expect(await f.launch()).toEqual({ stage: 'exit' });
  const args = ['serve', '--handover-to-host', '--managed-handover=preflight', '--profile-binding=' + managedBinding(input)];
  const env = { CINDY_MANAGED_HANDOVER: '1', CINDY_HOST_REGION: input.region,
    CINDY_HOST_DATA_DIR: f.target, CINDY_HOST_APP_DATA_DIR: input.appData };
  const check = (changes = {}, argv = args, vars = env, packaged = true) =>
    validateManagedServe({ ...input, ...changes }, f.target, packaged, argv, vars);
  expect(check().phase).toBe('preflight');
  expect(() => check({}, args.map(arg => arg.replace('preflight', 'start')))).toThrow();
  expect(() => check({ version: '9.9.9' })).toThrow();
  expect(() => check({ source: input.appData })).toThrow();
  expect(() => check({}, args, { ...env, CINDY_MANAGED_HANDOVER: '' })).toThrow();
  expect(() => check({}, args, { ...env, CINDY_HOST_REGION: 'cn' })).toThrow();
  expect(() => check({}, args, { ...env, CINDY_HOST_DATA_DIR: input.appData })).toThrow();
  expect(() => check({}, args, env, false)).toThrow();
  expect(() => check({}, args.slice(1))).toThrow();
  expect(() => check({}, ['status', ...args.slice(1)])).toThrow();
  expect(() => check({}, [...args, '--extra'])).toThrow();
});

posix('holds the coordinator lock until actual process death without exempting live writers', async () => {
  const f = await fixture();
  const input = f.ports.current();
  const lock = acquireManagedLock(input)!;
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
  await once(child, 'spawn');
  try {
    expect(acquireManagedLock(input)).toBeNull();
    await expect(waitForRetiringDesktop(child.pid!, AbortSignal.timeout(50))).rejects.toThrow();
    lock.assertCurrent();
    const exited = once(child, 'exit');
    child.stdin.end();
    await exited;
    await waitForRetiringDesktop(child.pid!, AbortSignal.timeout(2000));
  } finally { child.stdin.end(); lock.release(); }
  const next = acquireManagedLock(input)!;
  next.assertCurrent();
  next.release();
});

posix.each(['darwin', 'win32', 'linux'] as const)('serial supervisor relays verified phases and coalesces a second launch on %s', async platform => {
  const f = await fixture(platform);
  const context = f.ports.current();
  async function rebootMessage() {
    try { await managedRoute(context, 'REBOOT'); }
    catch (error) { return error instanceof AdmissionError ? recoveryMessage(error, key => key) : 'invalid'; }
    return 'unexpected';
  }
  expect(await rebootMessage()).not.toContain('[PH-REBOOT]');
  f.ports.waitForDesktopExit = async () => { throw new Error('exit interrupted'); };
  expect(await f.launch()).toEqual({ stage: 'exit' });
  const desktop = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
  await once(desktop, 'spawn');
  const binding = managedBinding(context);
  const plan = { ...context, target: f.target, sourceScope: cutoverScope(f.source), argument: '--handover-to-host' as const };
  const coordinate = () => runManagedCoordinator(f.ports.current(), desktop.pid!, binding, {
    async preflight(signal) {
      const status = await f.ports.preflight(plan, signal);
      return status.code === 'WRITER_RESTART_REQUIRED' ? 75 : 1;
    },
    async start() {
      await f.ports.start(plan, new AbortController().signal);
      return { pid: f.endpoint.pid, exitCode: null, signalCode: null };
    },
  });
  const first = coordinate();
  try {
    expect(await coordinate()).toBeUndefined();
    expect(f.events).not.toContain('preflight');
  } finally {
    f.state.singleton = false;
    desktop.stdin.end();
  }
  expect(await first).toBe('REBOOT');
  expect(await rebootMessage()).toContain('[PH-REBOOT]');
  f.state.version = '9.0.0';
  expect(await coordinate()).toBe('VERIFY');
  f.state.version = context.version;
  expect(await coordinate()).toBe('REBOOT');
  expect(f.events).not.toContain('start');
  f.reboot();
  if (platform === 'win32') vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
  expect(await coordinate()).toBe('CLIENT');
  expect(await coordinate()).toBe('CLIENT');
  expect(f.events.filter(x => x === 'start')).toHaveLength(1);
  expect(f.events.filter(x => x === 'preflight')).toHaveLength(platform === 'linux' ? 0 : 1);
  f.state.badProof = true;
  expect(await coordinate()).toBe('VERIFY');
  expect(f.events.filter(x => x === 'start')).toHaveLength(1);
});

async function prepareAdoptedProfile() {
  const f = await fixture('darwin');
  await f.prepare();
  expect(await f.launch()).toMatchObject({ stage: 'authenticated', profile: f.target });
  const retired = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  await once(retired, 'exit');
  const context = f.ports.current();
  const binding = managedBinding(context);
  const scope = cutoverScope(f.target);
  const token = readFileSync(join(f.target, 'host-api-token'), 'utf8').trim();
  const startServer = async (endpoint: { instanceId: string; pid: number; baseUrl: string }, mode: 'ok' | 'busy' | 'bad-proof' = 'ok') => {
    const server = createServer((req, res) => {
      if (mode === 'busy') { res.writeHead(503).end(); return; }
      const nonce = String(req.headers['x-cindy-challenge']);
      if (!proofMatches(req.headers['x-cindy-proof'], cutoverProof(token, 'client', scope, endpoint, nonce))) {
        res.writeHead(403).end();
        return;
      }
      res.writeHead(204, { 'x-cindy-proof': cutoverProof(mode === 'bad-proof' ? 'bad' : token, 'host', scope, endpoint, nonce) }).end();
    });
    const socket = cutoverSocket(scope, endpoint.instanceId);
    server.listen(socket);
    await once(server, 'listening');
    dispose.push(async () => { server.close(); server.closeAllConnections(); await once(server, 'close'); });
    return { server, socket };
  };
  return { f, context, binding, scope, token, retiredPid: retired.pid!, startServer };
}

posix.each(['missing-socket', 'refused-socket'] as const)('recovers from stale host-endpoint.json (%s) via coordinate and authenticates the restarted Host', async kind => {
  const { f, context, binding, scope, retiredPid, startServer } = await prepareAdoptedProfile();
  await f.crashHost();
  const stale = { instanceId: randomUUID(), pid: process.pid + 50000, baseUrl: 'http://127.0.0.1:41234' };
  const staleSocket = cutoverSocket(scope, stale.instanceId);
  if (kind === 'refused-socket') {
    const killer = spawn(process.execPath, [
      '-e',
      'const s=require("node:net").createServer();s.listen(process.argv[1],()=>process.stdout.write("ready"));',
      staleSocket,
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    await once(killer.stdout!, 'data');
    killer.kill('SIGKILL');
    await once(killer, 'exit');
    dispose.push(() => rmSync(staleSocket, { force: true }));
  }
  writeFileSync(join(f.target, 'host-endpoint.json'), JSON.stringify(stale));
  expect(await managedRoute(context)).toBe('coordinate');
  const clientErr = await managedRoute(context, 'CLIENT').catch(error => error);
  expect(clientErr).toBeInstanceOf(AdmissionError);
  expect(recoveryMessage(clientErr, key => key)).toContain('[PH-OFFLINE]');

  const restarted = { instanceId: randomUUID(), pid: process.pid + 50001, baseUrl: 'http://127.0.0.1:41235' };
  let starts = 0;
  const result = await runManagedCoordinator(context, retiredPid, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      starts += 1;
      void startServer(restarted, 'ok').then(() => writeFile(join(f.target, 'host-endpoint.json'), JSON.stringify(restarted)));
      return { pid: restarted.pid, exitCode: null, signalCode: null };
    },
  });
  expect(result).toBe('CLIENT');
  expect(starts).toBe(1);
  expect(await managedRoute(context)).toBe('attach');
  expect(await managedRoute(context, 'CLIENT')).toBe('attach');
});

posix('attaches directly to a live adopted Host without spawning a replacement', async () => {
  const { context, binding, retiredPid } = await prepareAdoptedProfile();
  let starts = 0;
  expect(await managedRoute(context)).toBe('attach');
  expect(await managedRoute(context, 'CLIENT')).toBe('attach');
  const result = await runManagedCoordinator(context, retiredPid, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() { starts += 1; return { pid: process.pid + 50002, exitCode: null, signalCode: null }; },
  });
  expect(result).toBe('CLIENT');
  expect(starts).toBe(0);
});

posix('replaces an idle macOS Host from a previous login session inside runManagedCoordinator', async () => {
  const { f, context, binding, retiredPid, startServer } = await prepareAdoptedProfile();
  await f.crashHost();
  const staleSession = {
    instanceId: randomUUID(),
    pid: process.pid + 50020,
    baseUrl: 'http://127.0.0.1:41241',
    loginSession: 'darwin-audit:100001',
  };
  const oldServer = await startServer(staleSession, 'ok');
  writeFileSync(join(f.target, 'host-endpoint.json'), JSON.stringify(staleSession));

  const fresh = {
    instanceId: randomUUID(),
    pid: process.pid + 50021,
    baseUrl: 'http://127.0.0.1:41242',
    loginSession: 'darwin-audit:100002',
  };
  let stops = 0;
  let starts = 0;
  let stopTiming: { readonly timeoutMs: number; readonly requestTimeoutMs: number; readonly idleWaitMs: number } | undefined;
  const result = await runManagedCoordinator(context, retiredPid, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async readLoginSession() { return 'darwin-audit:100002'; },
    async stopStaleSessionHost(endpoint, _signal, timing) {
      stops += 1;
      stopTiming = timing;
      expect(endpoint.instanceId).toBe(staleSession.instanceId);
      oldServer.server.close();
      oldServer.server.closeAllConnections();
      rmSync(join(f.target, 'host-endpoint.json'), { force: true });
      return { status: 'stopped', alreadyStopped: false };
    },
    async start() {
      starts += 1;
      void startServer(fresh, 'ok').then(() => writeFile(join(f.target, 'host-endpoint.json'), JSON.stringify(fresh)));
      return { pid: fresh.pid, exitCode: null, signalCode: null };
    },
  });
  expect(result).toBe('CLIENT');
  expect(stops).toBe(1);
  expect(stopTiming).toEqual({ timeoutMs: 30_000, requestTimeoutMs: 6_000, idleWaitMs: 3_000 });
  expect(starts).toBe(1);
  expect(JSON.parse(readFileSync(join(f.target, 'host-endpoint.json'), 'utf8')).instanceId).toBe(fresh.instanceId);
});

posix('keeps a live stale macOS Host via real HTTP when a 10s request triggers bounded idleWaitMs 409', async () => {
  const { f, context, binding, retiredPid, startServer } = await prepareAdoptedProfile();
  await f.crashHost();
  const stopBodies: Array<Record<string, unknown>> = [];
  const slowDone = Promise.withResolvers<void>();
  let releaseSlow: (() => void) | undefined;
  const staleServer = createServer((req, res) => {
    if (req.url === '/slow') {
      const finish = () => {
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end('ok');
        }
        slowDone.resolve();
      };
      const slowTimeout = AbortSignal.timeout(10_000);
      slowTimeout.addEventListener('abort', finish, { once: true });
      releaseSlow = finish;
      return;
    }
    if (req.method === 'POST' && req.url === '/control/stop') {
      let raw = '';
      req.setEncoding('utf8').on('data', chunk => { raw += chunk; }).on('end', () => {
        const body = JSON.parse(raw) as Record<string, unknown>;
        stopBodies.push(body);
        const waitMs = typeof body.idleWaitMs === 'number' ? body.idleWaitMs : 30_000;
        AbortSignal.timeout(waitMs).addEventListener('abort', () => {
          if (!res.writableEnded) {
            res.writeHead(409, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'host_requests_active' }));
          }
        }, { once: true });
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>(resolve => staleServer.listen(0, '127.0.0.1', resolve));
  dispose.push(() => {
    releaseSlow?.();
    staleServer.closeAllConnections();
    staleServer.close();
  });
  const port = (staleServer.address() as { port: number }).port;
  const staleSession = {
    instanceId: randomUUID(),
    pid: process.pid,
    baseUrl: `http://127.0.0.1:${port}`,
    loginSession: 'darwin-audit:100001',
  };
  await startServer(staleSession, 'ok');
  writeFileSync(join(f.target, 'host-endpoint.json'), JSON.stringify(staleSession));

  const slowReq = fetch(`${staleSession.baseUrl}/slow`).catch(() => undefined);
  let starts = 0;
  const startedAt = performance.now();
  const result = await runManagedCoordinator(context, retiredPid, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async readLoginSession() { return 'darwin-audit:100002'; },
    async start() {
      starts += 1;
      return { pid: process.pid + 50030, exitCode: null, signalCode: null };
    },
  });
  const elapsedMs = performance.now() - startedAt;
  expect(result).toBe('CLIENT');
  expect(starts).toBe(0);
  expect(stopBodies).toHaveLength(1);
  expect(stopBodies[0]).toMatchObject({ whenIdle: true, unlessBusy: true, idleWaitMs: 3_000 });
  expect(elapsedMs).toBeLessThan(8_000);
  releaseSlow?.();
  await Promise.allSettled([slowReq, slowDone.promise]);
}, 15_000);

posix.each([
  ['timeout while endpoint still present', false, { status: 'timeout', pidAlive: true, endpointPresent: true, lockBusy: true }],
  ['timeout after endpoint already removed mid-shutdown', true, { status: 'timeout', pidAlive: true, endpointPresent: false, lockBusy: true }],
  ['unconfirmed endpoint missing while writer active', true, { status: 'unconfirmed', reason: 'endpoint_missing_while_writer_active' }],
  ['unconfirmed stop transport failed after endpoint removed', true, { status: 'unconfirmed', reason: 'stop_transport_failed' }],
  ['unconfirmed aborted while stopping', false, { status: 'unconfirmed', reason: 'aborted' }],
  ['tasks_running refusal after endpoint vanished', true, { status: 'unconfirmed', reason: 'tasks_running' }],
] as const)('returns BUSY without starting a replacement on stale-session %s', async (_label, deleteEndpoint, stopOutcome) => {
  const { f, context, binding, retiredPid, startServer } = await prepareAdoptedProfile();
  await f.crashHost();
  const staleSession = {
    instanceId: randomUUID(),
    pid: process.pid + 50028,
    baseUrl: 'http://127.0.0.1:41247',
    loginSession: 'darwin-audit:100001',
  };
  await startServer(staleSession, 'ok');
  writeFileSync(join(f.target, 'host-endpoint.json'), JSON.stringify(staleSession));

  let starts = 0;
  const result = await runManagedCoordinator(context, retiredPid, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async readLoginSession() { return 'darwin-audit:100002'; },
    async stopStaleSessionHost() {
      if (deleteEndpoint) rmSync(join(f.target, 'host-endpoint.json'), { force: true });
      return stopOutcome;
    },
    async start() {
      starts += 1;
      return { pid: process.pid + 50029, exitCode: null, signalCode: null };
    },
  });
  expect(result).toBe('BUSY');
  expect(starts).toBe(0);
});

posix('keeps a busy macOS Host from a previous login session without spawning a replacement', async () => {
  const { f, context, binding, retiredPid, startServer } = await prepareAdoptedProfile();
  await f.crashHost();
  const staleSession = {
    instanceId: randomUUID(),
    pid: process.pid + 50022,
    baseUrl: 'http://127.0.0.1:41243',
    loginSession: 'darwin-audit:100001',
  };
  await startServer(staleSession, 'ok');
  writeFileSync(join(f.target, 'host-endpoint.json'), JSON.stringify(staleSession));

  let stops = 0;
  let starts = 0;
  const result = await runManagedCoordinator(context, retiredPid, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async readLoginSession() { return 'darwin-audit:100002'; },
    async stopStaleSessionHost() {
      stops += 1;
      return { status: 'unconfirmed', reason: 'tasks_running' };
    },
    async start() {
      starts += 1;
      return { pid: process.pid + 50023, exitCode: null, signalCode: null };
    },
  });
  expect(result).toBe('CLIENT');
  expect(stops).toBe(1);
  expect(starts).toBe(0);
  expect(JSON.parse(readFileSync(join(f.target, 'host-endpoint.json'), 'utf8')).instanceId).toBe(staleSession.instanceId);
});

posix.each([
  ['matching', 'darwin-audit:100001'],
  ['unreadable', null],
] as const)('keeps macOS Host untouched when login session is %s', async (_label, currentSession) => {
  const { f, context, binding, retiredPid, startServer } = await prepareAdoptedProfile();
  await f.crashHost();
  const current = {
    instanceId: randomUUID(),
    pid: process.pid + 50024,
    baseUrl: 'http://127.0.0.1:41244',
    loginSession: 'darwin-audit:100001',
  };
  await startServer(current, 'ok');
  writeFileSync(join(f.target, 'host-endpoint.json'), JSON.stringify(current));

  let stops = 0;
  let starts = 0;
  const result = await runManagedCoordinator(context, retiredPid, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async readLoginSession() { return currentSession; },
    async stopStaleSessionHost() {
      stops += 1;
      return { status: 'stopped', alreadyStopped: false };
    },
    async start() {
      starts += 1;
      return { pid: process.pid + 50025, exitCode: null, signalCode: null };
    },
  });
  expect(result).toBe('CLIENT');
  expect(stops).toBe(0);
  expect(starts).toBe(0);
});

posix('managedRoute coordinates once for a stale macOS login session and attaches with notice on CLIENT return', async () => {
  const { f, context, startServer } = await prepareAdoptedProfile();
  await f.crashHost();
  const stale = {
    instanceId: randomUUID(),
    pid: process.pid + 50026,
    baseUrl: 'http://127.0.0.1:41245',
    loginSession: 'darwin-audit:100001',
  };
  await startServer(stale, 'ok');
  writeFileSync(join(f.target, 'host-endpoint.json'), JSON.stringify(stale));

  expect(await managedRoute(context, undefined, undefined, async () => 'darwin-audit:100002')).toBe('coordinate');
  expect(hasStaleMacLoginSessionNotice()).toBe(false);

  expect(await managedRoute(context, 'CLIENT', undefined, async () => 'darwin-audit:100002')).toBe('attach');
  expect(hasStaleMacLoginSessionNotice()).toBe(true);
  expect(consumeStaleMacLoginSessionNotice()).toBe(true);
  expect(hasStaleMacLoginSessionNotice()).toBe(false);

  expect(await managedRoute(context, undefined, undefined, async () => 'darwin-audit:100001')).toBe('attach');
  expect(hasStaleMacLoginSessionNotice()).toBe(false);

  expect(await managedRoute(context, undefined, undefined, async () => null)).toBe('attach');
  expect(hasStaleMacLoginSessionNotice()).toBe(false);
});

posix('managedRoute attaches without probing login session when older Host has no loginSession', async () => {
  const { f, context, startServer } = await prepareAdoptedProfile();
  await f.crashHost();
  const legacy = {
    instanceId: randomUUID(),
    pid: process.pid + 50027,
    baseUrl: 'http://127.0.0.1:41246',
  };
  await startServer(legacy, 'ok');
  writeFileSync(join(f.target, 'host-endpoint.json'), JSON.stringify(legacy));

  let reads = 0;
  expect(await managedRoute(context, undefined, undefined, async () => {
    reads += 1;
    return 'darwin-audit:100002';
  })).toBe('attach');
  expect(reads).toBe(0);
  expect(hasStaleMacLoginSessionNotice()).toBe(false);
});

posix.each(['bad-proof', 'busy-http', 'busy-lock', 'corrupt-endpoint'] as const)('fails closed without restarting when liveness check fails with non-offline error (%s)', async mode => {
  const { f, context, binding, retiredPid, startServer } = await prepareAdoptedProfile();
  const active = { instanceId: randomUUID(), pid: process.pid + 50010, baseUrl: 'http://127.0.0.1:41240' };
  let lockDb: DatabaseSync | undefined;
  if (mode === 'bad-proof') {
    await startServer(active, 'bad-proof');
    writeFileSync(join(f.target, 'host-endpoint.json'), JSON.stringify(active));
  } else if (mode === 'busy-http') {
    await startServer(active, 'busy');
    writeFileSync(join(f.target, 'host-endpoint.json'), JSON.stringify(active));
  } else if (mode === 'busy-lock') {
    await f.crashHost();
    writeFileSync(join(f.target, 'host-endpoint.json'), JSON.stringify(active));
    lockDb = new DatabaseSync(join(f.target, 'cindy-host-service.lock.db'));
    lockDb.exec('BEGIN EXCLUSIVE');
    dispose.push(() => lockDb?.close());
  } else {
    writeFileSync(join(f.target, 'host-endpoint.json'), '{broken');
  }
  const routeErr = await managedRoute(context).catch(error => error);
  expect(routeErr).toBeInstanceOf(AdmissionError);
  const expectedStage = mode === 'bad-proof' ? '[PH-PROOF]'
    : mode === 'corrupt-endpoint' ? '[PH-ENDPOINT]' : '[PH-BUSY]';
  expect(recoveryMessage(routeErr, key => key)).toContain(expectedStage);

  let starts = 0;
  const outcome = await runManagedCoordinator(context, retiredPid, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() { starts += 1; return { pid: process.pid + 50011, exitCode: null, signalCode: null }; },
  });
  expect(outcome).toBe(mode === 'busy-http' || mode === 'busy-lock' ? 'BUSY' : 'VERIFY');
  expect(starts).toBe(0);
});

async function windowsAlias() {
  const f = await fixture('win32');
  const input = f.ports.current();
  alias.actual = input.appData;
  alias.raw = input.appData.replace(/handover-[^/]+$/, 'RUNNER~1');
  const source = linuxCutoverPaths(alias.raw, input.region).source;
  expect(source).not.toBe(f.source);
  return { ...f, input, sourceAlias: source, fileAlias: join(source, 'handover-reboot.sqlite') };
}

posix('Windows profile alias publishes the physical transport receipt', async () => {
  const f = await windowsAlias();
  publishWindowsTransportClose(f.sourceAlias, f.input.boot, 'owner', 2, () => {});
  expect(readManagedReceipt(f.file, true).transport.scope).toBe(recordedCutoverScope(f.source));
});

posix('Windows profile alias reads the same single-link SQLite receipt', async () => {
  const f = await windowsAlias();
  publishWindowsTransportClose(f.source, f.input.boot, 'owner', 2, () => {});
  expect(retirementFileIdentity(f.fileAlias, 1n, true)).toBe(retirementFileIdentity(f.file, 1n, true));
  expect(readManagedReceipt(f.fileAlias, true)).toEqual(readManagedReceipt(f.file, true));
});

posix('Windows profile alias matches the Host reboot witness and binding', async () => {
  const f = await windowsAlias();
  const current = f.ports.current;
  f.ports.current = () => ({ ...current(), source: f.sourceAlias });
  expect(await f.launch()).toEqual({ stage: 'awaiting_system_reboot' });
  expect(managedBinding(f.ports.current())).toBe(managedBinding(current()));
  alias.raw = alias.actual.replace(/handover-([^/]+)$/, 'HANDOVER-$1');
  f.ports.current = () => ({ ...current(), source: linuxCutoverPaths(alias.raw, f.input.region).source, appData: alias.raw });
  expect(await f.launch()).toEqual({ stage: 'awaiting_system_reboot' });
});

posix('Windows profile alias cannot move to another root during publication', async () => {
  const f = await windowsAlias();
  const next = await fixture('win32');
  let checks = 0;
  expect(() => publishWindowsTransportClose(f.sourceAlias, f.input.boot, 'owner', 2, () => {
    if (++checks === 3) alias.actual = next.state.appData;
  })).toThrow();
  expect(checks).toBe(3);
  for (const path of [f.file, next.file]) expect(lstatSync(path, { throwIfNoEntry: false })).toBeUndefined();
  publishWindowsTransportClose(next.source, next.state.boot, 'other', 3, () => {});
  expect(() => managedBinding({ ...f.input, source: f.sourceAlias })).toThrow();
});

posix('Windows profile alias cannot retarget the managed lock', async () => {
  const f = await windowsAlias();
  const next = await fixture('win32');
  const lock = acquireManagedLock({ ...f.input, source: f.sourceAlias, appData: alias.raw });
  expect(lock).not.toBeNull();
  try {
    lock!.assertCurrent();
    expect(acquireManagedLock(f.input)).toBeNull();
    alias.actual = next.state.appData;
    expect(() => lock!.assertCurrent()).toThrow();
  } finally { lock?.release(); }
});

posix('Windows profile alias preserves a literal dev~1 and rejects a symbolic ancestor', async () => {
  const f = await windowsAlias();
  const literal = join(f.source, 'dev~1');
  mkdirSync(literal);
  publishWindowsTransportClose(literal, f.input.boot, 'owner', 2, () => {});
  const link = join(f.source, 'linked');
  symlinkSync(literal, link);
  expect(readManagedReceipt(join(literal, 'handover-reboot.sqlite'), true).transport.owner).toBe('owner');
  expect(() => readManagedReceipt(join(link, 'handover-reboot.sqlite'), true)).toThrow();
});

posix('Windows profile alias has one recovery scope across spellings', async () => {
  const f = await windowsAlias();
  expect(profileWitnessScope(f.sourceAlias, 'win32')).toBe(profileWitnessScope(f.source, 'win32'));
});

posix.each(['darwin', 'win32'] as const)(
  'first-start Pass-2 exit-75 after adoption with a fresh %s witness returns REBOOT instead of VERIFY',
  async platform => {
    const f = await fixture(platform);
    const context = f.ports.current();
    f.ports.waitForDesktopExit = async () => { throw new Error('exit interrupted'); };
    expect(await f.launch()).toEqual({ stage: 'exit' });
    const retired = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    await once(retired, 'exit');
    f.state.singleton = false;
    const binding = managedBinding(context);
    const plan = { ...context, target: f.target, sourceScope: cutoverScope(f.source), argument: '--handover-to-host' as const };
    const scope = profileWitnessScope(f.source, platform);
    const freshFingerprint = 'b'.repeat(64);
    let failPass2 = true;
    const writePendingAdoption = () => {
      const ledger = new DatabaseSync(join(f.target, 'writer-admission.sqlite'));
      try {
        ledger.exec('PRAGMA journal_mode=DELETE; CREATE TABLE handover(minimum INTEGER NOT NULL, state TEXT NOT NULL, profile TEXT NOT NULL)');
        ledger.prepare("INSERT INTO handover VALUES(1, 'pending', ?)").run(f.target);
      } finally { ledger.close(); }
      writeFileSync(join(f.target, 'writer-admission.adopted.json'), JSON.stringify({ version: 1, profile: f.target }));
    };
    const writeCurrentBootWitness = (bootId: string, fingerprint: string) => {
      const db = new DatabaseSync(f.file);
      try {
        if (platform === 'win32') {
          const row = db.prepare('SELECT receipt FROM windows_reboot WHERE id=1').get() as { receipt: string };
          db.prepare('INSERT OR REPLACE INTO windows_reboot VALUES(1,?,?,?,?,?,NULL)')
            .run(row.receipt, scope, context.machine, bootId, fingerprint);
        } else {
          db.prepare('INSERT OR REPLACE INTO reboot(id,scope,machine,boot,fingerprint) VALUES(1,?,?,?,?)')
            .run(scope, context.machine, bootId, fingerprint);
        }
      } finally { db.close(); }
    };
    const coordinate = () => runManagedCoordinator(f.ports.current(), retired.pid!, binding, {
      async preflight(signal) {
        const status = await f.ports.preflight(plan, signal);
        return status.code === 'WRITER_RESTART_REQUIRED' ? 75 : 1;
      },
      async start() {
        if (failPass2) {
          failPass2 = false;
          f.events.push('start-pass2-fail');
          writePendingAdoption();
          writeCurrentBootWitness(f.ports.current().boot, freshFingerprint);
          return { pid: process.pid + 50022, exitCode: 75, signalCode: null };
        }
        await f.ports.start(plan, new AbortController().signal);
        return { pid: f.endpoint.pid, exitCode: null, signalCode: null };
      },
    });

    expect(await coordinate()).toBe('REBOOT');

    f.reboot();
    if (platform === 'win32') vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
    expect(await coordinate()).toBe('REBOOT');
    const routeErr = await managedRoute(f.ports.current(), 'REBOOT').catch((e: unknown) => e);
    expect(routeErr).toBeInstanceOf(AdmissionError);
    expect(recoveryMessage(routeErr as AdmissionError, key => key)).toContain('[PH-REBOOT]');
    expect(await coordinate()).toBe('REBOOT');
    expect(f.events.filter(x => x === 'start-pass2-fail')).toHaveLength(1);

    f.reboot();
    if (platform === 'win32') vi.setSystemTime(Date.now() + 60_000);
    f.ports.start = async () => {
      f.events.push('start-boot3');
      const token = randomUUID();
      await writeFile(join(f.target, 'host-api-token'), token);
      await writeFile(join(f.target, 'host-endpoint.json'), JSON.stringify(f.endpoint));
      const srv = createServer((req, res) => {
        const nonce = String(req.headers['x-cindy-challenge']);
        if (!proofMatches(req.headers['x-cindy-proof'], cutoverProof(token, 'client', cutoverScope(f.target), f.endpoint, nonce))) {
          res.writeHead(403).end();
          return;
        }
        res.writeHead(204, { 'x-cindy-proof': cutoverProof(token, 'host', cutoverScope(f.target), f.endpoint, nonce) }).end();
      });
      srv.listen(cutoverSocket(cutoverScope(f.target), f.endpoint.instanceId));
      await once(srv, 'listening');
      dispose.push(async () => { srv.close(); srv.closeAllConnections(); await once(srv, 'close'); });
      f.state.host = 'running';
    };
    expect(await coordinate()).toBe('CLIENT');
  },
);

posix.each(['stale-witness', 'missing-witness', 'bad-exit-code', 'endpoint-present'] as const)(
  'first-start Pass-2 failure after adoption fails closed to VERIFY when %s',
  async mode => {
    const f = await fixture('darwin');
    await f.prepare();
    const input = f.ports.current();
    const scope = profileWitnessScope(f.source, 'darwin');
    f.ports.start = async () => {
      f.events.push('start');
      const ledger = new DatabaseSync(join(f.target, 'writer-admission.sqlite'));
      try {
        ledger.exec('PRAGMA journal_mode=DELETE; CREATE TABLE handover(minimum INTEGER NOT NULL, state TEXT NOT NULL, profile TEXT NOT NULL)');
        ledger.prepare("INSERT INTO handover VALUES(1, 'pending', ?)").run(f.target);
      } finally { ledger.close(); }
      writeFileSync(join(f.target, 'writer-admission.adopted.json'), JSON.stringify({ version: 1, profile: f.target }));
      const db = new DatabaseSync(f.file);
      try {
        if (mode === 'missing-witness') {
          db.exec('DELETE FROM reboot');
        } else if (mode !== 'stale-witness') {
          db.prepare('INSERT OR REPLACE INTO reboot(id,scope,machine,boot,fingerprint) VALUES(1,?,?,?,?)')
            .run(scope, input.machine, input.boot, 'c'.repeat(64));
        }
      } finally { db.close(); }
      if (mode === 'endpoint-present') {
        writeFileSync(join(f.target, 'host-endpoint.json'), JSON.stringify(f.endpoint));
      }
    };
    f.ports.waitForAdmission = async () => {
      throw exitRebootError(mode === 'bad-exit-code' ? 76 : 75);
    };

    expect(await f.launch()).toEqual({ stage: 'startup' });
  },
);
