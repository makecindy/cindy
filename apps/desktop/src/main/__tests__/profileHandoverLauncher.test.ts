import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { acquireHostAdmission, AdmissionError, isHostProfileAdopted, type HandoverGate } from '@cindy/maker-core/handover-gate';
import {
  cutoverProof, cutoverScope, cutoverSocket, proofMatches, retirementFileIdentity, retireDesktopTransports,
} from '../host-cutover-launch';
import { linuxCutoverPaths, publishLinuxRecord, publishLinuxRetirement, readLinuxCutover } from '../linuxCutoverBinding';
import { readSchemaMigrationBootIdentity } from '../localDb/schemaMigrationBootIdentity';
import { createProfileHandoverLauncher, type ProfileHandoverPorts } from '../profileHandoverLauncher';

const dispose: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of dispose.splice(0).reverse()) await close();
});

function readMacReceipt(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare('SELECT * FROM transport_close').all();
    expect(rows).toHaveLength(1);
    const reboot = db.prepare("SELECT name FROM sqlite_master WHERE name='reboot'").get()
      ? db.prepare('SELECT * FROM reboot WHERE id=1').get() : null;
    return { transport: rows[0], reboot } as ReturnType<ProfileHandoverPorts['readMacReceipt']>;
  } finally { db.close(); }
}

async function fixture(platform: 'darwin' | 'linux' = 'darwin') {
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
  const boot = process.platform === 'darwin' && platform === 'darwin'
    ? (await readSchemaMigrationBootIdentity())! : platform + ':' + randomUUID();
  const owner = { dataOwnerId: 'test-owner' as string | null, generation: 9 };
  const context = { appData, packaged: true, managed: true, platform: platform as NodeJS.Platform,
    version: '1.2.3', region, source, boot, machine: 'a'.repeat(64) } as const;
  const state = { ...context, version: String(context.version), host: 'absent' as ReturnType<ProfileHandoverPorts['hostState']>,
    locked: true, singleton: true, badProof: false, sealed: true, elapsed: 0, responding: () => {} };
  const endpoint = { instanceId: randomUUID(), pid: process.pid, baseUrl: 'http://127.0.0.1:3456' };
  const events: string[] = [];
  const checkpoint = join(appData, 'supervisor');
  const reboot = () => { state.boot = platform + ':' + randomUUID(); };
  async function proof() {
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
      } else if (process.platform === 'darwin') {
        await retireDesktopTransports(source, ports.owner, ports.holdsDesktopSingleton, close);
      } else {
        await close();
        writeFileSync(file, '', { mode: 0o600 });
        const db = new DatabaseSync(file);
        try {
          db.exec('CREATE TABLE transport_close(id,boot,scope,identity,owner,generation)');
          db.prepare('INSERT INTO transport_close VALUES(?,?,?,?,?,?)').run(randomBytes(24).toString('hex'),
            boot, cutoverScope(source), retirementFileIdentity(file), account.dataOwnerId!, account.generation);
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
      const mac = platform === 'darwin' ? await proof() : undefined;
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
      dispose.push(lease.release);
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
      dispose.push(async () => { server.close(); await once(server, 'close'); });
      state.host = 'running';
    },
    waitForAdmission: async () => endpoint,
  };
  const launch = () => createProfileHandoverLauncher(ports)();
  const prepare = async () => {
    expect(await launch()).toEqual({ stage: 'awaiting_system_reboot' });
    reboot();
  };
  return { state, ports, owner, source, target, file, events, endpoint, launch, prepare, reboot };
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
        db.exec(change === 'missing' ? 'DELETE FROM reboot' : 'UPDATE reboot SET ' + change + " = '" + '0'.repeat(64) + "'");
      } finally { db.close(); }
    }
    return result;
  };
  expect(await f.launch()).toEqual({ stage: 'witness' });
  expect(f.events).not.toContain('saved');
});

posix('rejects a lost checkpoint and a changed version or physical source across restart', async () => {
  const f = await fixture();
  const load = f.ports.load;
  f.ports.load = () => null;
  expect(await f.launch()).toEqual({ stage: 'checkpoint' });
  f.ports.load = load;
  f.reboot();
  f.state.version = '1.2.4';
  expect(await f.launch()).toEqual({ stage: 'checkpoint' });
  f.state.version = '1.2.3';
  renameSync(f.source, f.source + '-old');
  mkdirSync(f.source);
  expect(await f.launch()).toEqual({ stage: 'checkpoint' });
  expect(f.events).not.toContain('start');
});

posix.each(['profile', 'spawn'])('never retries startup or requests a second reboot after %s failure', async failure => {
  const f = await fixture();
  await f.prepare();
  if (failure === 'profile') await writeFile(join(f.source, 'settings.json'), '{}');
  else f.ports.start = async () => { f.events.push('start'); throw new Error(f.source); };
  expect(await f.launch()).toEqual({ stage: 'startup' });
  expect(await f.launch()).toEqual({ stage: 'startup' });
  expect(f.events.filter(x => x === 'start')).toHaveLength(1);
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
