import { resolveVerifiedWindowsPhysicalPath } from './windowsPhysicalPathCore.js';
import { type Surrender, transportCloseSql, withSharedRetirement } from './sharedTaskRetirementProofCore.js';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { recoveryFailure, unavailableHost } from './profileHandoverRecovery.js';
import { readSchemaMigrationBootIdentity } from './localDb/schemaMigrationBootIdentity.js';
import { publishLinuxRetirement, type LinuxPaths } from './linuxCutoverBinding.js';
import { request } from 'node:http';
import { join } from 'node:path';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import { AdmissionError } from '@cindy/maker-core/handover-gate';

export interface CutoverEndpoint {
  instanceId: string;
  baseUrl: string;
  pid: number;
}

export function cutoverScope(directory: string): string {
  try {
    const profile = realpathSync.native(directory);
    const stat = lstatSync(profile, { bigint: true });
    if (!stat.isDirectory() || !stat.ino) throw recoveryFailure('DIRECTORY');
    return createHash('sha256').update(JSON.stringify([profile, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)])).digest('hex');
  } catch (error) {
    if (error instanceof AdmissionError) throw error;
    throw recoveryFailure('DIRECTORY');
  }
}

export function cutoverSocket(scope: string, instanceId: string): string {
  const id = createHash('sha256').update(scope + '/' + instanceId).digest('hex').slice(0, 32);
  return process.platform === 'win32' ? '\\\\.\\pipe\\cindy-cutover-' + id : join('/tmp', 'cindy-cutover-' + id);
}

export function cutoverProof(token: string, role: 'client' | 'host', scope: string, endpoint: CutoverEndpoint, nonce: string): string {
  return createHmac('sha256', token).update(JSON.stringify(['desktop-cutover-v1', role, scope, endpoint.instanceId, endpoint.baseUrl, endpoint.pid, nonce])).digest('hex');
}

export function proofMatches(received: unknown, expected: string): boolean {
  return typeof received === 'string' && /^[a-f0-9]{64}$/.test(received) &&
    timingSafeEqual(Buffer.from(received, 'hex'), Buffer.from(expected, 'hex'));
}

export async function authenticateCutoverClient(profile: string, endpoint: CutoverEndpoint) {
  if (!/^[a-f0-9-]{36}$/.test(endpoint.instanceId) || !Number.isSafeInteger(endpoint.pid) || endpoint.pid < 1 ||
      !/^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/.test(endpoint.baseUrl)) throw recoveryFailure('ENDPOINT');
  const scope = cutoverScope(profile);
  let token: string;
  try { token = readFileSync(join(profile, 'host-api-token'), 'utf8').trim(); }
  catch { throw recoveryFailure('PROOF'); }
  if (!token) throw recoveryFailure('PROOF');
  const nonce = randomBytes(32).toString('hex');
  const received = await new Promise<unknown>((resolve, reject) => {
    const req = request({ socketPath: cutoverSocket(scope, endpoint.instanceId), path: '/', method: 'POST',
      headers: { 'x-cindy-challenge': nonce, 'x-cindy-proof': cutoverProof(token, 'client', scope, endpoint, nonce) },
      signal: AbortSignal.timeout(3_000), agent: false }, response => {
      response.resume();
      if (response.statusCode === 503) return reject(recoveryFailure('BUSY'));
      resolve(response.statusCode === 204 && response.headers['x-cindy-proof']);
    });
    req.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') return reject(unavailableHost(profile));
      reject(recoveryFailure(['EBUSY', 'EAGAIN', 'ETIMEDOUT', 'ABORT_ERR'].includes(error.code ?? '') ? 'BUSY' : 'PROOF'));
    });
    req.end();
  });
  if (scope !== cutoverScope(profile)) throw recoveryFailure('DIRECTORY');
  if (!proofMatches(received, cutoverProof(token, 'host', scope, endpoint, nonce)))
    throw recoveryFailure('PROOF');
  try {
    return { scope, directory: join(realpathSync.native(profile), CLIENT_REGISTRY_DIRECTORY) };
  } catch {
    throw new AdmissionError('HANDOVER_UNVERIFIED');
  }
}

export const CLIENT_REGISTRY_DIRECTORY = 'host-client-singleton';
export const CLIENT_REGISTRY_MIGRATION_LOCK = BRAND_IDENTITY.dbFilePrefix + '-local-v1.local-profile-migration.json.mutation-lock.sqlite';

let client: { scope: string; directory: string; directoryIdentity: string; instance: string; url: string } | undefined;

export function hasCutoverWitness(profile: string): boolean {
  return lstatSync(join(profile, 'handover-reboot.sqlite'), { bigint: true, throwIfNoEntry: false }) !== undefined;
}

export async function attachAdoptedDesktop(profile: string, env: NodeJS.ProcessEnv): Promise<void> {
  client = undefined;
  let stage: 'DIRECTORY' | 'ENDPOINT' = 'DIRECTORY';
  try {
    cutoverScope(profile);
    const file = join(profile, 'host-endpoint.json');
    if (!lstatSync(file, { bigint: true, throwIfNoEntry: false })) throw unavailableHost(profile);
    stage = 'ENDPOINT';
    const endpoint = JSON.parse(readFileSync(file, 'utf8')) as CutoverEndpoint;
    if ((env.CINDY_HOST_INSTANCE && env.CINDY_HOST_INSTANCE !== endpoint.instanceId) ||
        (env.CINDY_HOST_API && new URL(env.CINDY_HOST_API).origin !== endpoint.baseUrl))
      throw recoveryFailure('INSTANCE');
    const grant = await authenticateCutoverClient(profile, endpoint);
    stage = 'DIRECTORY';
    mkdirSync(grant.directory, { recursive: true, mode: 0o700 });
    if (realpathSync.native(grant.directory) !== grant.directory) throw recoveryFailure('DIRECTORY');
    client = { ...grant, directoryIdentity: cutoverScope(grant.directory), instance: endpoint.instanceId, url: endpoint.baseUrl };
    env.CINDY_HOST_API = endpoint.baseUrl;
    env.CINDY_HOST_INSTANCE = endpoint.instanceId;
  } catch (error) {
    if (error instanceof AdmissionError) throw error;
    throw recoveryFailure(stage);
  }
}

export function authenticatedClientSingleton(profile: string, env: NodeJS.ProcessEnv): string | undefined {
  try { return checkSingleton(profile, env); }
  catch { throw recoveryFailure('DIRECTORY'); }
}

function checkSingleton(profile: string, env: NodeJS.ProcessEnv) {
  if (!client) return;
  if (client.scope !== cutoverScope(profile) || client.instance !== env.CINDY_HOST_INSTANCE || client.url !== env.CINDY_HOST_API)
    throw new AdmissionError('HANDOVER_UNVERIFIED');
  if (realpathSync.native(client.directory) !== client.directory || cutoverScope(client.directory) !== client.directoryIdentity)
    throw new AdmissionError('HANDOVER_UNVERIFIED');
  const lock = CLIENT_REGISTRY_MIGRATION_LOCK;
  for (const name of ['.dev-instances', lock, lock + '-wal', lock + '-shm', lock + '-journal']) {
    const entry = lstatSync(join(client.directory, name), { bigint: true, throwIfNoEntry: false });
    if (entry && (name === '.dev-instances' ? !entry.isDirectory() : !entry.isFile() || entry.nlink !== 1n))
      throw new AdmissionError('HANDOVER_UNVERIFIED');
  }
  return client.directory;
}

function windowsIdentity(path: string, kind: 'directory' | 'file', maxLinks = 1n) {
  try {
    return resolveVerifiedWindowsPhysicalPath({ lstatSync, realpathSync }, path, { platform: 'win32', kind, maxLinks });
  } catch {
    throw new AdmissionError('HANDOVER_UNVERIFIED');
  }
}

export function retirementFileIdentity(file: string, links = 1n, windows = process.platform === 'win32') {
  const stat = windows ? windowsIdentity(file, 'file', links).stat : lstatSync(file, { bigint: true });
  if (!stat.isFile() || !stat.ino || stat.nlink !== links || (!windows &&
      ((stat.mode & 0o077n) || !process.getuid || Number(stat.uid) !== process.getuid()))) throw new AdmissionError('HANDOVER_UNVERIFIED');
  return [stat.dev, stat.ino, stat.birthtimeNs].join('/');
}

const insertClose = 'INSERT INTO transport_close VALUES(?,?,?,?,?,?)';

export function publishWindowsTransportClose(rawProfile: string, boot: string, owner: string, generation: number,
  assertCurrent: () => void) {
  assertCurrent();
  if (!/^win32:(?!00000000-0000-0000-0000-000000000000$)[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(boot) ||
      !owner.trim() || !Number.isSafeInteger(generation) || generation < 0)
    throw recoveryFailure('VERIFY');
  const profile = windowsIdentity(rawProfile, 'directory').canonical;
  const scope = cutoverScope(profile);
  const checkRoot = () => {
    if (windowsIdentity(rawProfile, 'directory').canonical !== profile || scope !== cutoverScope(profile))
      throw recoveryFailure('DIRECTORY');
  };
  const id = randomBytes(24).toString('hex');
  const stage = join(profile, '.handover-' + id);
  const file = join(profile, 'handover-reboot.sqlite');
  closeSync(openSync(stage, 'wx', 0o600));
  const identity = retirementFileIdentity(stage, 1n, true);
  try {
    const db = new DatabaseSync(stage);
    try {
      db.exec('PRAGMA synchronous=FULL; BEGIN IMMEDIATE; CREATE TABLE transport_close(id TEXT PRIMARY KEY, boot TEXT, scope TEXT, identity TEXT, owner TEXT, generation INTEGER)');
      db.prepare(insertClose).run(id, boot, scope, identity, owner, generation);
      assertCurrent();
      checkRoot();
      db.exec('COMMIT');
    } finally { db.close(); }
    assertCurrent();
    checkRoot();
    if (identity !== retirementFileIdentity(stage, 1n, true))
      throw recoveryFailure('DIRECTORY');
    if (process.platform === 'win32') {
      execFileSync(join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
        ['-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference='Stop'; [IO.File]::Move($env:CINDY_STAGE,$env:CINDY_RECEIPT)"],
        { windowsHide: true, timeout: 3000, stdio: 'ignore', env: { ...process.env, CINDY_STAGE: stage, CINDY_RECEIPT: file } });
    } else linkSync(stage, file);
  } finally {
    const entry = lstatSync(stage, { bigint: true, throwIfNoEntry: false });
    if (entry && scope === cutoverScope(profile) && retirementFileIdentity(stage, entry.nlink, true) === identity)
      unlinkSync(stage);
  }
  checkRoot();
  if (retirementFileIdentity(file, 1n, true) !== identity) throw recoveryFailure('VERIFY');
}

export async function retireDesktopTransports(profile: string, owner: () => { dataOwnerId: string | null; generation: number },
  holdsSingleton: () => boolean, closeTransports: () => Promise<void | Surrender>, linux?: LinuxPaths, managedWindows = false) {
  const before = { ...owner() };
  if (managedWindows && process.platform === 'win32') windowsIdentity(profile, 'directory');
  const scope = cutoverScope(profile);
  const boot = await readSchemaMigrationBootIdentity();
  if (!boot || !holdsSingleton() || !before.dataOwnerId) throw new AdmissionError('HANDOVER_UNVERIFIED');
  const started = performance.now();
  const deadline = AbortSignal.timeout(10_000);
  let proof: void | Surrender;
  let expired!: () => void;
  try {
    proof = await Promise.race([closeTransports(), new Promise<never>((_, reject) => {
      expired = () => reject(new AdmissionError('HANDOVER_UNVERIFIED'));
      deadline.addEventListener('abort', expired, { once: true });
    })]);
  } finally { deadline.removeEventListener('abort', expired); }
  if (deadline.aborted || performance.now() - started >= 10_000) throw recoveryFailure('VERIFY');
  const after = owner();
  if (!holdsSingleton() || scope !== cutoverScope(profile) || before.dataOwnerId !== after.dataOwnerId ||
      before.generation !== after.generation) throw new AdmissionError('HANDOVER_UNVERIFIED');
  if (managedWindows && process.platform === 'win32') {
    if (proof !== undefined) throw new AdmissionError('HANDOVER_UNVERIFIED');
    return publishWindowsTransportClose(profile, boot, before.dataOwnerId, before.generation, () => {
      const now = owner();
      if (!holdsSingleton() || before.dataOwnerId !== now.dataOwnerId || before.generation !== now.generation ||
          scope !== cutoverScope(profile)) throw recoveryFailure('VERIFY');
    });
  }
  if (linux && process.platform === 'linux')
    return publishLinuxRetirement(linux, profile, boot, before.dataOwnerId, before.generation, proof);
  const { id, shared } = withSharedRetirement(profile, profile, { id: randomBytes(24).toString('hex'), boot,
    owner: before.dataOwnerId, generation: before.generation }, proof);
  const file = join(profile, '.handover-' + id);
  closeSync(openSync(file, 'wx', 0o600));
  try {
    const identity = retirementFileIdentity(file);
    if (process.platform !== 'darwin' || !Number.isSafeInteger(before.generation)) throw new AdmissionError('HANDOVER_UNVERIFIED');
    const write = promisify(execFile)('/usr/bin/sqlite3', ['-batch', '-bail', '-init', '/dev/null', file], {
      timeout: 3000, maxBuffer: 4096, env: { LC_ALL: 'C' },
    });
    write.child.stdin?.on('error', () => {});
    write.child.stdin?.end(transportCloseSql([id, boot, scope, identity, before.dataOwnerId], before.generation, shared));
    await write;
    const current = owner();
    if (!holdsSingleton() || current.generation !== before.generation || current.dataOwnerId !== before.dataOwnerId)
      throw new AdmissionError('HANDOVER_UNVERIFIED');
    if (identity !== retirementFileIdentity(file) || scope !== cutoverScope(profile)) throw new AdmissionError('HANDOVER_UNVERIFIED');
    proof?.assertSurrendered();
    linkSync(file, join(profile, 'handover-reboot.sqlite'));
  } finally {
    try { unlinkSync(file); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
}
