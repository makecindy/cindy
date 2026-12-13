import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { BlockList, isIP } from 'node:net';
import { check, digest, physical, script } from './package-checks.ts';

const key = 'safe-storage/cindy_auth_session_v1.enc';
const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');
const unspecified = new BlockList();
unspecified.addAddress('0.0.0.0', 'ipv4');
unspecified.addAddress('::', 'ipv6');
function matches(list: BlockList, host: string) {
  return list.check(host, isIP(host) === 6 ? 'ipv6' : 'ipv4');
}
type Witness = { host: string; port: number };
type ProbeSet = { aRefresh: Witness; external: Witness; loopback: Witness; proxy: Witness; fallback: Witness };
type Result = { kind: 'decoded'; identity: string } | { kind: 'rejected' };
type Codec = {
  offline(dir: string, targets: Witness[]): boolean;
  read(dir: string, value: string): Result;
  paired(dir: string, good: string, bad: string): boolean;
};
export function codecReply(r: { error?: Error; status: number | null; signal: string | null; stdout: string }) {
  check(!r.error && r.signal === null && (r.status === 0 || r.status === 1), 'codec-runtime-failure');
  try { return { code: r.status, body: JSON.parse(r.stdout) }; } catch { throw new Error('codec-response-invalid'); }
}
export async function packagedCodec(host: string, expected: { runtime: string; codec: string }): Promise<Codec> {
  check(process.platform === 'win32', 'requires-windows');
  const layout = JSON.parse(await readFile(await physical(path.join(host, 'release.json')), 'utf8'));
  const runtimeDir = path.join(host, 'resources', 'credential-runtime') + path.sep;
  const binary = await physical(path.resolve(host, layout.electronBinary));
  const codec = await physical(path.join(host, 'bin/electron-codec.cjs'));
  check(binary.startsWith(runtimeDir) && await digest(binary) === expected.runtime && await digest(codec) === expected.codec, 'runtime-identity');
  function invoke(dir: string, entry: string, input: object) {
    const env = { ...process.env, CINDY_HOST_DATA_DIR: dir, CINDY_HOST_CREDENTIAL_APP: 'Cindy' };
    for (const name of ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE']) delete (env as NodeJS.ProcessEnv)[name];
    const r = spawnSync(binary, [entry], { cwd: dir, input: JSON.stringify(input), encoding: 'utf8', env, windowsHide: true, timeout: 30000 });
    return codecReply(r);
  }
  return {
    offline(dir, targets) {
      const { code, body } = invoke(dir, script('codec-probe.cjs'), { probes: targets });
      return code === 0 && Array.isArray(body.result) && body.result.length === targets.length && body.result.every((v: unknown) => v === true);
    },
    read(dir, value) {
      const { code, body } = invoke(dir, codec, { operation: 'decrypt', value });
      if (code === 1 && body?.error === 'CREDENTIAL_STORE_UNAVAILABLE') return { kind: 'rejected' };
      check(code === 0 && typeof body?.value === 'string' && body.value.length > 0, 'codec-response-invalid');
      return { kind: 'decoded', identity: createHash('sha256').update(body.value).digest('hex') };
    },
    paired(dir, good, bad) {
      const { code, body } = invoke(dir, script('codec-probe.cjs'), { good, bad });
      return code === 0 && body.result === true;
    },
  };
}

type Isolation = {
  witnesses: ProbeSet;
  originalRecordDigest: string;
  candidateStore?: Partial<Record<'desktop' | 'host', (dir: string) => Promise<Result | null>>>;
  assertOwnedStoppedAndEgressDenied(): Promise<void>;
  refreshCountA(): Promise<number>;
  verifyOriginalSessionAfterColdStart(): Promise<boolean>;
};
export async function checkCredentialCopy(runRoot: string, codec: Codec, isolation: Isolation) {
  const unavailable = { status: 'blocked' as const, reason: 'network-isolation-unproven' };
  const admitted = () => isolation.assertOwnedStoppedAndEgressDenied().then(() => true, () => false);
  const root = await physical(runRoot);
  const a = path.join(root, 'A');
  const state = path.join(a, 'Local State'), record = path.join(a, key);
  if (!await admitted()) return unavailable;
  const probes = ['aRefresh', 'external', 'loopback', 'proxy', 'fallback'].map(k => isolation.witnesses[k as keyof ProbeSet]);
  if (!probes.every(p => p && isIP(p.host) && Number.isInteger(p.port) && p.port > 0 && p.port <= 65535)) return unavailable;
  const external = isolation.witnesses.external.host;
  if (!matches(loopback, isolation.witnesses.loopback.host) || matches(loopback, external) || matches(unspecified, external)) return unavailable;
  const count = await isolation.refreshCountA().catch(() => NaN);
  if (!Number.isSafeInteger(count) || count < 0) return { status: 'blocked' as const, reason: 'no-session-counter' };
  const preflight = await mkdtemp(path.join(root, 'preflight-'));
  try { if (!codec.offline(preflight, probes)) return unavailable; }
  finally { await rm(preflight, { recursive: true, force: true }); }
  const originals = [state, record];
  const backup = record + '.bak';
  if (await lstat(backup).catch(err => { if (err.code !== 'ENOENT') throw err; return null; })) originals.push(backup);
  for (const file of originals) {
    await physical(file);
    const s = await stat(file); check(s.isFile() && s.nlink === 1, 'unsafe-source');
  }
  const baseline = await Promise.all(originals.map(digest));
  if (!await admitted()) return unavailable;
  const backupResult = { host: 'blocked', desktop: 'blocked' };
  const errors: unknown[] = [];
  const c = await mkdtemp(path.join(root, 'C-'));
  const file = path.join(c, key);
  try {
    await mkdir(path.dirname(file)); await copyFile(state, path.join(c, 'Local State'));
    await copyFile(record, file);
    check(await digest(path.join(c, 'Local State')) === baseline[0] && await digest(file) === baseline[1], 'copy-mismatch');
    const osKey = async (dir: string) => JSON.parse(await readFile(path.join(dir, 'Local State'), 'utf8')).os_crypt?.encrypted_key;
    const expectedKey: unknown = await osKey(c);
    check(typeof expectedKey === 'string' && expectedKey.length > 0, 'missing-local-state-key');
    const good = await readFile(file, 'utf8');
    const data = Buffer.from(good, 'base64');
    check(data.length >= 2 && data.toString('base64') === good, 'invalid-fixture-record');
    data[data.length - 1] ^= 1;
    const bad = data.toString('base64');
    const cold = async () => codec.read(c, await readFile(file, 'utf8'));
    const first = await cold();
    check(first.kind === 'decoded' && first.identity === isolation.originalRecordDigest, 'intact-control');
    await rename(file, file + '.bak');
    if (isolation.candidateStore?.host) {
      check(await isolation.candidateStore.host(c) === null, 'unexpected-host-backup-read');
      check(!await lstat(file).then(() => true, err => { if (err.code !== 'ENOENT') throw err; return false; }), 'host-restored-backup');
      check(await digest(file + '.bak') === baseline[1], 'host-modified-backup');
      backupResult.host = 'primary-missing';
    }
    if (isolation.candidateStore?.desktop) {
      const recovered = await isolation.candidateStore.desktop(c);
      check(recovered?.kind === 'decoded' && recovered.identity === first.identity && await digest(file) === baseline[1], 'desktop-backup-recovery');
      backupResult.desktop = 'restored';
    }
    await rm(file + '.bak', { force: true });
    await writeFile(file, bad);
    check((await cold()).kind === 'rejected', 'damaged-record-accepted');
    check(codec.paired(c, good, bad), 'codec-fault-not-attributable-to-ciphertext');
    await writeFile(file, good);
    const restored = await cold();
    check(restored.kind === 'decoded' && restored.identity === first.identity, 'restored-control');
    check(await osKey(c) === expectedKey, 'local-state-key-changed');
  } catch (error) { errors.push(error); }
  try {
    check(await isolation.refreshCountA() === count, 'a-session-refreshed');
    for (const [i, original] of originals.entries()) check(await digest(original) === baseline[i], 'a-changed');
  } catch (error) { errors.push(error); }
  try { await rm(c, { recursive: true, force: true }); } catch (error) { errors.push(error); }
  if (errors.length > 1) throw new AggregateError(errors, 'credential-fixture-multiple-failures', { cause: errors[0] });
  if (errors.length) throw errors[0];
  check(await isolation.verifyOriginalSessionAfterColdStart(), 'original-session-unavailable');
  const status = Object.values(backupResult).includes('blocked') ? 'blocked' : 'passed';
  return { status, copy: 'passed', backup: backupResult, damage: 'passed', refreshDeltaA: 0 };
}
