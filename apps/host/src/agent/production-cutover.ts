import { admitRetiredPluginWriter } from './m7/pluginTaskRetirementCore.js';
import Database from 'better-sqlite3';
import { retiredWriterPath, sharedRetirementBinder } from '../../../desktop/src/main/sharedTaskRetirementProofCore.js';
import { execFile as run } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import { captureWindowsStartup, openWindowsCutover, type WindowsCutoverPorts } from './windows-production-cutover.js';
import { discoverLinuxCutover, openLinuxCutover } from './linux-production-cutover.js';
import { openRebootWitness } from './reboot-witness.js';
import { localWriterBoot, prepareRetirementCutover } from './retirement-coordinator.js';
import { createDesktopScanner } from './profile-coexistence.js';
import { admitHostProfile } from './handover-admission.js';
import { once } from 'node:events';
import { chmodSync, lstatSync, realpathSync, unlinkSync, watch } from 'node:fs';
import { join } from 'node:path';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import { createServer } from 'node:http';
import {
  CLIENT_REGISTRY_DIRECTORY, cutoverScope, cutoverSocket, cutoverProof, proofMatches, hasCutoverWitness, retirementFileIdentity,
  type CutoverEndpoint,
} from '../../../desktop/src/main/host-cutover-launch.js';
import { cutoverProofV2, parseCutoverReleaseIdentity } from '../../../desktop/src/main/hostReleaseIdentityCore.js';
import { hostPackagedReleaseIdentity } from '../runtime-layout.mjs';
import { knownHostLeaseFileState, type HostRuntimeLease } from '../runtime-lock.js';
import { acquireDesktopStartupBarrier, type StartupBarrier } from './platform-startup-barrier.js';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import type { DomainAdmissionLease } from '../assembly/domain-admission.js';

async function acquireClientBarrier(profile: string): Promise<StartupBarrier | undefined> {
  if (process.platform === 'darwin' || process.platform === 'win32') return acquireDesktopStartupBarrier(profile);
}

export function monitorOriginalRegistration(profile: string) {
  const lock = BRAND_IDENTITY.dbFilePrefix + '-local-v1.local-profile-migration.json.mutation-lock.sqlite';
  const names = [lock, lock + '-journal', lock + '-wal', lock + '-shm', '.dev-instances'];
  const scope = cutoverScope(profile);
  const lifetime = new AbortController();
  const lose = () => lifetime.abort(new AdmissionError('WRITER_STILL_RUNNING'));
  const watcher = watch(profile, { persistent: false }, (_, name) => {
    if (name == null || names.includes(name.split(/[\\/]/, 1)[0])) lose();
  });
  watcher.on('error', lose);
  const watches = [watcher];
  const stamp = () => names.map(name => {
    const entry = lstatSync(join(profile, name), { bigint: true, throwIfNoEntry: false });
    if (!entry) return '-';
    if (name === '.dev-instances' ? !entry.isDirectory() : !entry.isFile() || entry.nlink !== 1n)
      throw new AdmissionError('HANDOVER_UNVERIFIED');
    return [entry.dev, entry.ino, entry.size, entry.ctimeNs, entry.mtimeNs].join('/');
  }).join('|');
  try {
    const initial = stamp();
    for (const name of names) {
      const file = join(profile, name);
      if (lstatSync(file, { bigint: true, throwIfNoEntry: false })) {
        const tracked = watch(file, { persistent: false }, lose);
        tracked.on('error', lose);
        watches.push(tracked);
      }
    }
    if (initial !== stamp()) throw new AdmissionError('WRITER_STILL_RUNNING');
    return {
      signal: lifetime.signal,
      assertCurrent() {
        try { if (scope !== cutoverScope(profile) || initial !== stamp()) lose(); }
        catch { lose(); }
        lifetime.signal.throwIfAborted();
      },
      close() { for (const tracked of watches) tracked.close(); },
    };
  } catch (error) { for (const tracked of watches) tracked.close(); throw error; }
}

export async function listenForCutoverClient(lease: AdmissionLease, endpoint: CutoverEndpoint, token: string,
  acquireBarrier = acquireClientBarrier, onLost?: () => void) {
  return listenForProfileClient(lease, endpoint, token, acquireBarrier, onLost);
}

function createServiceLockLease(profile: string, service: HostRuntimeLease): DomainAdmissionLease {
  let canonicalProfile: string;
  try {
    canonicalProfile = realpathSync.native(profile);
  } catch {
    throw new AdmissionError('HANDOVER_UNVERIFIED');
  }
  const validLockPath = service.lockPath === join(profile, 'cindy-host-service.lock.db')
    || service.lockPath === join(canonicalProfile, 'cindy-host-service.lock.db');
  if (!validLockPath) throw new AdmissionError('HANDOVER_UNVERIFIED');
  const assertCurrent = () => {
    let currentProfile: string;
    let stamp: ReturnType<typeof lstatSync>;
    try {
      currentProfile = realpathSync.native(profile);
      stamp = lstatSync(service.lockPath, { bigint: true });
    } catch {
      throw new AdmissionError('HANDOVER_UNVERIFIED');
    }
    if (currentProfile !== canonicalProfile || knownHostLeaseFileState(service.lockPath, stamp) !== 'held') {
      throw new AdmissionError('HANDOVER_UNVERIFIED');
    }
  };
  assertCurrent();
  return { profile: canonicalProfile, assertCurrent };
}

export function listenForServiceClient(profile: string, service: HostRuntimeLease, endpoint: CutoverEndpoint,
  token: string, onLost: () => void) {
  if (!parseCutoverReleaseIdentity(endpoint)?.region) throw new AdmissionError('HANDOVER_UNVERIFIED');
  return listenForProfileClient(createServiceLockLease(profile, service), endpoint, token, async () => undefined, onLost);
}

async function listenForProfileClient(lease: Pick<AdmissionLease, 'profile' | 'assertCurrent'>,
  endpoint: CutoverEndpoint, token: string, acquireBarrier: typeof acquireClientBarrier, onLost?: () => void) {
  lease.assertCurrent();
  const scope = cutoverScope(lease.profile);
  const socket = cutoverSocket(scope, endpoint.instanceId);
  const barrier = await acquireBarrier(lease.profile);
  let registration: ReturnType<typeof monitorOriginalRegistration> | undefined;
  try { if (barrier) registration = monitorOriginalRegistration(lease.profile); }
  catch (error) { await barrier?.release(); throw error; }
  const signal = barrier && registration && AbortSignal.any([barrier.signal, registration.signal]);
  const assertCurrent = () => {
    signal?.throwIfAborted();
    registration?.assertCurrent();
    lease.assertCurrent();
    barrier?.assertCurrent();
  };
  const boundRelease = parseCutoverReleaseIdentity(endpoint);
  const hasPartialRelease = !boundRelease && (
    endpoint.version !== undefined || endpoint.commit !== undefined || endpoint.region !== undefined
  );
  if (hasPartialRelease) throw new AdmissionError('HANDOVER_UNVERIFIED');
  const server = createServer({ maxHeaderSize: 2048, headersTimeout: 3000, requestTimeout: 3000 }, (req, res) => {
    const nonce = req.headers['x-cindy-challenge'];
    try {
      const protocolVersion = req.headers['x-cindy-cutover-version'];
      if (req.method !== 'POST' || req.url !== '/' || typeof nonce !== 'string' || !/^[a-f0-9]{64}$/.test(nonce)) {
        res.writeHead(403).end();
        return;
      }
      if (boundRelease) {
        if (protocolVersion !== '2'
            || !proofMatches(req.headers['x-cindy-proof'], cutoverProofV2(token, 'client', scope, endpoint, boundRelease, nonce))) {
          res.writeHead(403).end();
          return;
        }
        assertCurrent();
        if (scope !== cutoverScope(lease.profile)) throw new Error('profile changed');
        res.writeHead(204, {
          'x-cindy-cutover-version': '2',
          'x-cindy-proof': cutoverProofV2(token, 'host', scope, endpoint, boundRelease, nonce),
        }).end();
        return;
      }
      if (protocolVersion !== undefined
          || !proofMatches(req.headers['x-cindy-proof'], cutoverProof(token, 'client', scope, endpoint, nonce))) {
        res.writeHead(403).end();
        return;
      }
      assertCurrent();
      if (scope !== cutoverScope(lease.profile)) throw new Error('profile changed');
      res.writeHead(204, { 'x-cindy-proof': cutoverProof(token, 'host', scope, endpoint, nonce) }).end();
    } catch { res.writeHead(409).end(); }
  });
  let closing: Promise<void> | undefined;
  const release = () => {
    if (closing) return closing;
    signal?.removeEventListener('abort', lost);
    registration?.close();
    server.close();
    server.closeAllConnections();
    closing = barrier?.release() ?? Promise.resolve();
    return closing;
  };
  const lost = () => {
    void release().catch(() => {});
    onLost?.();
  };
  signal?.addEventListener('abort', lost, { once: true });
  try {
    assertCurrent();
    const ready = once(server, 'listening', { signal });
    server.listen(socket);
    await ready;
    if (process.platform !== 'win32') chmodSync(socket, 0o600);
    assertCurrent();
    return release;
  } catch (error) { await release(); throw error; }
}

function readDesktopRetirement(profile: string) {
  const file = join(profile, 'handover-reboot.sqlite');
  const links = lstatSync(file, { bigint: true }).nlink;
  if (links !== 1n && links !== 2n) throw new AdmissionError('HANDOVER_UNVERIFIED');
  const identity = retirementFileIdentity(file, links);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF');
    const rows = db.prepare('SELECT * FROM transport_close').all();
    const row = rows[0];
    if (rows.length !== 1 || row.scope !== cutoverScope(profile) || row.identity !== identity ||
        identity !== retirementFileIdentity(file, links) || typeof row.id !== 'string' || !/^[a-f0-9]{48}$/.test(row.id) ||
        typeof row.boot !== 'string' || !row.boot || typeof row.owner !== 'string' || !row.owner ||
        !Number.isSafeInteger(row.generation)) throw new AdmissionError('HANDOVER_UNVERIFIED');
    const unpublished = links === 2n ? join(profile, '.handover-' + row.id) : undefined;
    if (unpublished && retirementFileIdentity(unpublished, 2n) !== identity) throw new AdmissionError('HANDOVER_UNVERIFIED');
    return { unpublished, id: row.id, boot: row.boot, identity, owner: row.owner, generation: Number(row.generation), shared: row.shared };
  } catch { throw new AdmissionError('HANDOVER_UNVERIFIED'); } finally { db.close(); }
}

const execFile = promisify(run);

async function userProcessTable() {
  const sampledAt = Date.now();
  const query = execFile('/bin/ps', ['-U', String(process.getuid!()), '-o', 'uid=,pid=,ppid=,lstart=,comm='], {
    timeout: 4000, maxBuffer: 4 * 1024 * 1024, env: { LC_ALL: 'C', TZ: 'UTC0' },
  });
  const output = await query;
  const rows = new Map<number, { parent: number; identity: string; stable: boolean; desktop: boolean }>();
  for (const line of output.stdout.trimEnd().split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.+)$/.exec(line);
    if (!match) throw new AdmissionError('HANDOVER_UNVERIFIED');
    const pid = Number(match[2]);
    if (Number(match[1]) === process.getuid?.() && pid !== query.child.pid)
      rows.set(pid, { parent: Number(match[3]), identity: createHash('sha256').update(match[4] + '/' + match[5]).digest('hex'),
        desktop: /(?:^|\/)(?:Cindy|Electron)(?:\.app\/|$)/i.test(match[5]), stable: Date.parse(match[4] + ' GMT') + 1000 < sampledAt });
  }
  if (!rows.has(process.pid)) throw new AdmissionError('HANDOVER_UNVERIFIED');
  return rows;
}

type WindowsGate = { enabled: true; ports?: WindowsCutoverPorts };
type Startup = Awaited<ReturnType<typeof captureDefaultStartup>> | { windows: Awaited<ReturnType<typeof captureWindowsStartup>> };

export function captureCutoverStartup(profile: string, requested?: boolean): ReturnType<typeof captureDefaultStartup>;
export function captureCutoverStartup(profile: string, requested: boolean, windows: WindowsGate): Promise<Startup>;
export async function captureCutoverStartup(profile: string, requested = false, windows?: WindowsGate): Promise<Startup> {
  if (windows?.enabled === true && (process.platform === 'win32' || windows.ports)) {
    if (!hasCutoverWitness(profile)) {
      if (requested) throw new AdmissionError('HANDOVER_UNVERIFIED');
      return;
    }
    try { return { windows: await captureWindowsStartup(profile, windows.ports) }; }
    catch { throw new AdmissionError('HANDOVER_UNVERIFIED'); }
  }
  return captureDefaultStartup(profile, requested);
}

async function captureDefaultStartup(profile: string, requested: boolean) {
  if (process.platform === 'linux') {
    const linux = discoverLinuxCutover(profile, requested);
    return linux && { linux };
  }
  if (!hasCutoverWitness(profile)) {
    if (requested) throw new AdmissionError('HANDOVER_UNVERIFIED');
    return;
  }
  if (process.platform !== 'darwin') throw new AdmissionError('HANDOVER_UNVERIFIED');
  const retired = readDesktopRetirement(profile);
  const boot = await localWriterBoot();
  const before = await userProcessTable();
  const scope = cutoverScope(profile);
  const stamp = lstatSync(profile, { bigint: true });
  const started = await execFile('/usr/sbin/sysctl', ['-n', 'kern.boottime'], { timeout: 4000, env: { LC_ALL: 'C' } });
  const match = /\bsec\s*=\s*(\d+)\s*,/.exec(started.stdout);
  if (!match || !stamp.isDirectory()) throw new AdmissionError('HANDOVER_UNVERIFIED');
  const quietSinceBoot = stamp.ctimeNs < BigInt(match[1]) * 1_000_000_000n;
  return { scope, before, boot, retired, quietSinceBoot, revision: String(stamp.ctimeNs) };
}

export async function openProductionCutover(profile: string, snapshot: Awaited<ReturnType<typeof captureCutoverStartup>>,
  acquire = acquireDesktopStartupBarrier, inventory = userProcessTable) {
  if (!snapshot || 'linux' in snapshot) return;
  if ('windows' in snapshot) return openWindowsCutover(profile, snapshot.windows, monitorOriginalRegistration);
  const barrier = await acquire(profile);
  let store: DatabaseSync | undefined;
  let witness: ReturnType<typeof openRebootWitness> | undefined;
  let registration: ReturnType<typeof monitorOriginalRegistration> | undefined;
  try {
    registration = monitorOriginalRegistration(profile);
    const guard = registration;
    const signal = AbortSignal.any([barrier.signal, guard.signal]);
    const assertCurrent = () => {
      signal.throwIfAborted();
      barrier.assertCurrent();
      guard.assertCurrent();
      if (snapshot.scope !== cutoverScope(profile)) throw new AdmissionError('HANDOVER_UNVERIFIED');
    };
    assertCurrent();
    const unexpected = (after: Awaited<ReturnType<typeof inventory>>, known: typeof after) => [...after].some(([pid]) => {
      const visited = new Set<number>();
      let current = pid;
      let desktop = false;
      while (current > 1 && !visited.has(current)) {
        if (current === barrier.singletonPid) return false;
        const row = after.get(current);
        if (!row) break;
        const prior = known.get(current);
        if (current === process.pid) return desktop;
        if (prior?.stable && prior.identity === row.identity) return desktop || (pid !== current && row.desktop);
        desktop ||= row.desktop;
        visited.add(current);
        current = row.parent;
      }
      return true;
    });
    const awaitQuiet = async (known: Awaited<ReturnType<typeof inventory>>, check = assertCurrent, abort: AbortSignal | undefined = signal) => {
      const deadline = performance.now() + 5000;
      while (unexpected(await inventory(), known)) {
        check();
        if (performance.now() >= deadline) throw new AdmissionError('WRITER_RESTART_REQUIRED');
        await delay(100, undefined, { signal: abort });
      }
      check();
    };
    const verifyReceipt = () => {
      assertCurrent();
      const receipt = readDesktopRetirement(profile);
      if (receipt.id !== snapshot.retired.id || receipt.identity !== snapshot.retired.identity ||
          receipt.boot !== snapshot.retired.boot || receipt.owner !== snapshot.retired.owner ||
          receipt.generation !== snapshot.retired.generation || receipt.shared !== snapshot.retired.shared) throw new AdmissionError('HANDOVER_UNVERIFIED');
    };
    verifyReceipt();
    const publication = readDesktopRetirement(profile);
    if (publication.shared !== snapshot.retired.shared) throw new AdmissionError('HANDOVER_UNVERIFIED');
    if (publication.unpublished) {
      unlinkSync(publication.unpublished);
      verifyReceipt();
    }
    witness = openRebootWitness(profile);
    const db = store = new DatabaseSync(join(profile, 'handover-reboot.sqlite'));
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA journal_mode=PERSIST; CREATE TABLE IF NOT EXISTS clean_exit(id INTEGER PRIMARY KEY CHECK(id=1), boot TEXT, receipt TEXT, ledger TEXT, fingerprint TEXT, cohort TEXT, close_id TEXT, revision TEXT)');
    verifyReceipt();
    const clean = db.prepare('SELECT * FROM clean_exit WHERE id=1').get();
    const ledgerId = () => {
      const entry = lstatSync(join(profile, 'writer-admission.sqlite'), { bigint: true });
      if (!entry.isFile() || entry.nlink !== 1n || !entry.ino) throw new AdmissionError('HANDOVER_UNVERIFIED');
      return [entry.dev, entry.ino, entry.birthtimeNs].join('/');
    };
    const cleanRestart = async (fingerprint: string) => {
      if (!clean || clean.boot !== snapshot.boot.boot || clean.receipt !== snapshot.retired.id) return false;
      verifyReceipt();
      if (clean.ledger !== ledgerId() || clean.fingerprint !== fingerprint || typeof clean.cohort !== 'string') {
        db.exec('DELETE FROM clean_exit');
        return false;
      }
      await awaitQuiet(clean.revision === snapshot.revision ? snapshot.before : new Map(JSON.parse(clean.cohort)));
      return true;
    };
    const scan = createDesktopScanner(profile, undefined, undefined, { requireAdmissionClient: true });
    const proof = await prepareRetirementCutover({ target: profile, witness, cleanRestart, readBoot: async () => snapshot.boot,
      barrier: {
        assertCurrent, observedTreeExited: async () => false,
        writers: async () => ({ complete: true, pids: await scan() }),
        async assertRebootWindowCovered() {
          verifyReceipt();
          if (!snapshot.quietSinceBoot || snapshot.retired.boot === snapshot.boot.boot)
            throw new AdmissionError('WRITER_RESTART_REQUIRED');
          await awaitQuiet(snapshot.before);
        },
        async transports() {
          verifyReceipt();
          return { telegram: 'closed', discord: 'closed', feishu: 'closed' };
        },
      },
    });
    let released: Promise<void> | undefined;
    let admitted = false;
    let checkpoint: { id: string; cohort: Awaited<ReturnType<typeof inventory>> } | undefined;
    return {
      bindPluginTaskRetirement(lease: AdmissionLease) {
        admitRetiredPluginWriter(lease, db, publication.owner, () => {
          if (released || !admitted) throw new AdmissionError('HANDOVER_UNVERIFIED');
          verifyReceipt();
        });
      },
      bindSharedTaskRetirement: sharedRetirementBinder(profile, profile, publication, () => {
        if (released || !admitted) throw new AdmissionError('HANDOVER_UNVERIFIED');
        verifyReceipt();
      }, owner => {
        const writer = new Database(retiredWriterPath(profile, owner), { timeout: 0, fileMustExist: true });
        try { writer.exec('BEGIN EXCLUSIVE'); } finally { writer.close(); }
      }),
      cutover: { ...proof, sealRetirement() {
        verifyReceipt();
        db.exec('DELETE FROM clean_exit');
        proof.sealRetirement?.();
        admitted = true;
      } }, signal,
      clientBarrier: { ...barrier, async release() {} },
      async checkpoint() {
        verifyReceipt();
        const cohort = await inventory();
        const fingerprint = await proof.rememberShutdown();
        verifyReceipt();
        const id = randomUUID();
        db.prepare('INSERT OR REPLACE INTO clean_exit VALUES(1,?,?,?,?,?,?,NULL)')
          .run(snapshot.boot.boot, snapshot.retired.id, ledgerId(), fingerprint, JSON.stringify([...cohort]), id);
        checkpoint = { id, cohort };
      },
      async finishClean(releaseLocks: () => void) {
        const exit = checkpoint;
        if (!exit) throw new AdmissionError('HANDOVER_UNVERIFIED');
        verifyReceipt();
        await barrier.release();
        releaseLocks();
        const check = () => {
          guard.assertCurrent();
          if (snapshot.scope !== cutoverScope(profile) || lstatSync(join(profile, 'SingletonLock'), { bigint: true, throwIfNoEntry: false }))
            throw new AdmissionError('WRITER_STILL_RUNNING');
        };
        check();
        const revision = String(lstatSync(profile, { bigint: true }).ctimeNs);
        await awaitQuiet(exit.cohort, check, guard.signal);
        if ((await createDesktopScanner(profile, undefined, undefined, { includeClients: true, readOnly: true })()).length)
          throw new AdmissionError('WRITER_STILL_RUNNING');
        check();
        if (revision !== String(lstatSync(profile, { bigint: true }).ctimeNs)) return;
        db.prepare('UPDATE clean_exit SET revision=? WHERE id=1 AND close_id=?').run(revision, exit.id);
      },
      release() {
        if (!released) {
          guard.close();
          try { db.close(); witness?.close(); } finally { released = barrier.release(); }
        }
        return released;
      },
    };
  } catch (error) {
    try { registration?.close(); store?.close(); witness?.close(); } finally { await barrier.release(); }
    throw error;
  }
}

export async function startHostProfileCutover(profile: string, startup: Awaited<ReturnType<typeof captureCutoverStartup>>,
  drizzle: string, held: () => boolean, releaseServiceLease: () => void, serviceClient?: HostRuntimeLease) {
  const open = async () => {
    if (serviceClient && startup) throw new AdmissionError('HANDOVER_UNVERIFIED');
    if (startup && 'linux' in startup) {
      if (!startup.linux || startup.linux.paths.target !== profile) throw new AdmissionError('HANDOVER_UNVERIFIED');
      return openLinuxCutover(startup.linux.paths, undefined, startup.linux.receipt);
    }
    return openProductionCutover(profile, startup);
  };
  const cutover = await open().catch(error => { releaseServiceLease(); throw error; });
  const occupancy = await admitHostProfile(profile, drizzle, cutover?.cutover, held).catch(async error => {
    try { await cutover?.release(); } finally { releaseServiceLease(); }
    throw error;
  });
  const bind = cutover && 'bindSharedTaskRetirement' in cutover && cutover.bindSharedTaskRetirement;
  const lease = occupancy.admission;
  if (lease && cutover && 'bindPluginTaskRetirement' in cutover && typeof cutover.bindPluginTaskRetirement === 'function')
    cutover.bindPluginTaskRetirement(lease);
  let released = false;
  let serviceAdmission: DomainAdmissionLease | null = null;
  if (serviceClient && !startup && !lease) {
    try {
      const serviceLease = createServiceLockLease(profile, serviceClient);
      serviceAdmission = {
        profile: serviceLease.profile,
        assertCurrent() {
          if (released) throw new AdmissionError('HANDOVER_UNVERIFIED');
          serviceLease.assertCurrent();
        },
      };
    } catch (error) {
      try { occupancy.release(); } finally { releaseServiceLease(); }
      throw error;
    }
  }
  let opening: ReturnType<typeof listenForCutoverClient> | undefined;
  return {
    admission: lease,
    serviceAdmission,
    bindSharedTaskRetirement: bind && lease ? (current: Parameters<typeof bind>[1]) => bind(lease, current) : undefined,
    signal: cutover?.signal,
    clientRegistry(directory: string) { return occupancy.admission || serviceClient ? join(directory, CLIENT_REGISTRY_DIRECTORY) : directory; },
    listen(endpoint: CutoverEndpoint, token: string, lost: () => void) {
      const packaged = endpoint.version === undefined && endpoint.commit === undefined
        ? hostPackagedReleaseIdentity() : null;
      const boundEndpoint: CutoverEndpoint = packaged ? { ...endpoint, ...packaged } : endpoint;
      if (serviceClient) opening = listenForServiceClient(profile, serviceClient, boundEndpoint, token, lost);
      else if (occupancy.admission && cutover)
        opening = listenForCutoverClient(occupancy.admission, boundEndpoint, token, async () => cutover.clientBarrier, lost);
      else throw new AdmissionError('HANDOVER_UNVERIFIED');
      return opening;
    },
    async drainClients(stopProxy: () => Promise<unknown>) {
      try { await stopProxy(); } finally { if (opening) await (await opening)(); }
    },
    async finishCleanShutdown(removeEndpoint?: () => void) {
      if (!cutover || !('checkpoint' in cutover) || cutover.signal.aborted) return;
      released = true;
      removeEndpoint?.();
      await cutover.checkpoint();
      await cutover.finishClean(() => { try { occupancy.release(); } finally { releaseServiceLease(); } });
    },
    async closeAfterShutdown(release: () => void) {
      released = true;
      try { await cutover?.release(); } finally { release(); }
    },
    release() {
      released = true;
      try { void cutover?.release(); } finally { occupancy.release(); }
    },
  };
}
