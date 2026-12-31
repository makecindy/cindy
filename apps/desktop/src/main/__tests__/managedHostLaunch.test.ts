import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cutoverScope, retirementFileIdentity } from '../host-cutover-launch';
import { recoveryFailure, recoveryStage } from '../handoverFailureCore';
import { linuxCutoverPaths } from '../linuxCutoverBinding';
import { sendCredentialKey } from '../managedCredentialKey';
import * as launcher from '../profileHandoverLauncher';

const posix = it.skipIf(process.platform === 'win32');
const mac = it.runIf(process.platform === 'darwin');
const owner = { dataOwnerId: 'fixture', generation: 1 };
const key = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
const here = (file: string) => pathToFileURL(path.resolve(import.meta.dirname, file)).href;
const execPath = process.execPath;
let appData: string;

beforeEach(() => {
  appData = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'managed-launch-')));
});
afterEach(async () => {
  process.execPath = execPath;
  vi.unstubAllEnvs();
  await rm(appData, { recursive: true, force: true });
});

function installed(host: string) {
  const resources = path.join(appData, 'app', 'Resources');
  const bin = path.join(resources, 'cindy-host', 'bin');
  const desktop = path.join(appData, 'app', 'MacOS', 'Cindy');
  mkdirSync(bin, { recursive: true });
  mkdirSync(path.dirname(desktop), { recursive: true });
  writeFileSync(desktop, 'desktop fixture');
  writeFileSync(path.join(bin, 'node'), `#!/bin/sh\nexec '${execPath}' "$@"\n`, { mode: 0o755 });
  writeFileSync(path.join(bin, 'host.mjs'), host);
  writeFileSync(path.join(resources, 'cindy-host', 'release.json'), JSON.stringify({
    version: '1.2.3', platform: 'darwin', arch: process.arch, region: 'global' }));
  const { source } = linuxCutoverPaths(appData, 'global');
  mkdirSync(path.join(source, 'safe-storage'), { recursive: true });
  const session = path.join(source, 'safe-storage', 'auth-session.enc');
  writeFileSync(session, 'sealed sign-in');
  process.execPath = desktop;
  return { resources, bin, source, session, desktop,
    input: { source, appData, region: 'global' as const, version: '1.2.3', platform: 'darwin' as const } };
}

function recordSwitch(source: string) {
  const file = path.join(source, 'handover-reboot.sqlite');
  writeFileSync(file, '', { mode: 0o600 });
  chmodSync(file, 0o600);
  const id = randomBytes(24).toString('hex');
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE transport_close(id,boot,scope,identity,owner,generation)');
    db.prepare('INSERT INTO transport_close VALUES(?,?,?,?,?,?)').run(id, 'darwin:fixture', cutoverScope(source),
      retirementFileIdentity(file, 1n, false), owner.dataOwnerId, owner.generation);
  } finally { db.close(); }
  return id;
}

function reporter() {
  const report = path.join(appData, 'report.json');
  const host = `import { writeFileSync, renameSync } from 'node:fs';
import inspector from 'node:inspector';
import { setTimeout as delay } from 'node:timers/promises';
const { receiveCredentialKey } = await import(${JSON.stringify(here('../managedCredentialKey.ts'))});
const key = (await receiveCredentialKey()).toString('hex');
process.kill(process.pid, 'SIGUSR1');
await delay(200);
writeFileSync(${JSON.stringify(report + '.tmp')}, JSON.stringify({ key, args: process.argv.slice(2), flags: process.execArgv,
  env: process.env, debugger: inspector.url() ?? null }));
renameSync(${JSON.stringify(report + '.tmp')}, ${JSON.stringify(report)});
`;
  return { host, report: () => vi.waitFor(() => JSON.parse(readFileSync(report, 'utf8')), { timeout: 15_000 }), started: () => existsSync(report) };
}
const verify = async () => () => {};
const credential = (read: () => Buffer) => ({ read, readOrCreate: async () => read() });

posix('hands the key to the coordinator without leaving it in arguments, settings or an open debugger', async () => {
  const child = reporter();
  const f = installed(child.host);
  recordSwitch(f.source);
  vi.stubEnv('NODE_USE_SYSTEM_CA', '');
  vi.stubEnv('NODE_COMPILE_CACHE', '/untrusted');
  vi.stubEnv('OPENSSL_CONF', '/untrusted');
  vi.stubEnv('CODEX_HOME', '/tools/codex');
  const readKey = vi.fn(() => key);
  expect(await launcher.enterManagedDesktop(f.input, f.resources, verify, undefined, undefined, credential(readKey))).toBe('coordinate');
  const seen = await child.report();
  expect(readKey).toHaveBeenCalledOnce();
  expect(seen.key).toBe(key.toString('hex'));
  expect(seen.flags).toEqual(['--use-system-ca', '--disable-sigusr1']);
  expect(seen.debugger).toBeNull();
  expect(seen.args).toContain('--managed-handover=coordinate');
  expect(seen.env).toMatchObject({ CODEX_HOME: '/tools/codex', CINDY_HOST_DATA_DIR: f.source });
  expect(seen.env).not.toHaveProperty('NODE_COMPILE_CACHE');
  expect(seen.env).not.toHaveProperty('OPENSSL_CONF');
  const visible = JSON.stringify([seen.args, seen.flags, seen.env]);
  for (const encoding of ['hex', 'base64', 'latin1'] as const) expect(visible).not.toContain(key.toString(encoding));
});

posix('omits --use-system-ca and propagates NODE_USE_SYSTEM_CA=0 when explicitly disabled', async () => {
  const child = reporter();
  const f = installed(child.host);
  recordSwitch(f.source);
  vi.stubEnv('NODE_USE_SYSTEM_CA', '0');
  expect(await launcher.enterManagedDesktop(f.input, f.resources, verify, undefined, undefined, credential(() => key))).toBe('coordinate');
  const seen = await child.report();
  expect(seen.flags).toEqual(['--disable-sigusr1']);
  expect(seen.env).toMatchObject({ NODE_USE_SYSTEM_CA: '0', CINDY_HOST_DATA_DIR: f.source });
});

posix('an unreadable key stops a switched profile with its own guidance and leaves everything in place', async () => {
  const child = reporter();
  const f = installed(child.host);
  recordSwitch(f.source);
  const record = readFileSync(path.join(f.source, 'handover-reboot.sqlite'));
  const failure = await launcher.enterManagedDesktop(f.input, f.resources, verify, undefined, undefined,
    credential(() => { throw recoveryFailure('KEYCHAIN'); })).catch(error => error);
  expect(recoveryStage(failure)).toBe('KEYCHAIN');
  expect(readFileSync(f.session, 'utf8')).toBe('sealed sign-in');
  expect(readFileSync(path.join(f.source, 'handover-reboot.sqlite'))).toEqual(record);
  expect(child.started()).toBe(false);
});

posix('the first switch waits for a readable key, asks once per start and then passes it on', async () => {
  const child = reporter();
  const f = installed(child.host);
  const diagnostic = vi.fn();
  const refused = vi.fn((report?: (check: 'desktop-credential-refused') => void): Buffer => {
    report?.('desktop-credential-refused');
    throw recoveryFailure('KEYCHAIN');
  });
  const enter = (readKey: () => Buffer) => launcher.enterManagedDesktop(f.input, f.resources, verify, undefined, undefined, credential(readKey));
  expect(await enter(refused)).toBe('retire');
  expect(refused).not.toHaveBeenCalled();
  expect(launcher.requestManagedRetirement(owner, diagnostic)).toBe(false);
  expect(launcher.requestManagedRetirement(owner, diagnostic)).toBe(false);
  expect(refused).toHaveBeenCalledOnce();
  expect(diagnostic).toHaveBeenCalledExactlyOnceWith('desktop-credential-refused');
  expect(launcher.pendingManagedRetirement(f.source, owner)).toBeUndefined();
  expect(readFileSync(f.session, 'utf8')).toBe('sealed sign-in');

  expect(await enter(() => key)).toBe('retire');
  expect(launcher.requestManagedRetirement(owner)).toBe(true);
  const start = launcher.pendingManagedRetirement(f.source, owner)!;
  recordSwitch(f.source);
  await start();
  expect((await child.report()).key).toBe(key.toString('hex'));
});

posix('a refused key leaves the chosen custom version exactly as it was', async () => {
  const f = installed('');
  const id = randomUUID();
  const versions = path.join(f.source, 'cindy-versions');
  const executable = path.join(versions, 'versions', id, 'runtime', 'Cindy.app', 'Contents', 'MacOS', 'Cindy');
  const selected = path.join(versions, 'selected.json');
  const choice = JSON.stringify({ id }) + '\n';
  mkdirSync(path.dirname(executable), { recursive: true });
  writeFileSync(executable, 'custom version');
  writeFileSync(selected, choice);
  const enter = (readKey: () => Buffer) => launcher.enterManagedDesktop(f.input, f.resources, verify, undefined, undefined, credential(readKey));
  const untouched = () => {
    expect(readFileSync(selected, 'utf8')).toBe(choice);
    expect(readFileSync(executable, 'utf8')).toBe('custom version');
    expect(existsSync(path.join(f.source, 'handover-reboot.sqlite'))).toBe(false);
  };

  expect(await enter(() => { throw recoveryFailure('KEYCHAIN'); })).toBe('retire');
  expect(launcher.requestManagedRetirement(owner)).toBe(false);
  expect(launcher.pendingManagedRetirement(f.source, owner)).toBeUndefined();
  untouched();

  const readKey = vi.fn(() => key);
  expect(await enter(readKey)).toBe('retire');
  const switching = path.join(versions, 'pending.json');
  writeFileSync(switching, JSON.stringify({ id: randomUUID(), pid: process.pid }) + '\n');
  expect(launcher.requestManagedRetirement(owner)).toBe(false);
  expect(readKey).not.toHaveBeenCalled();
  await rm(switching);
  untouched();

  expect(await enter(readKey)).toBe('retire');
  expect(launcher.requestManagedRetirement(owner)).toBe(true);
  untouched();
  const start = launcher.pendingManagedRetirement(f.source, owner)!;
  expect(JSON.parse(readFileSync(selected, 'utf8'))).toEqual({ id: 'original' });
  start.restoreCustomVersionSelection();
  untouched();
});

mac('a Mac Host only starts with a key from the desktop', async () => {
  const f = installed('');
  const id = recordSwitch(f.source);
  const node = path.join(f.bin, 'node');
  copyFileSync(execPath, node, constants.COPYFILE_FICLONE);
  chmodSync(node, 0o755);
  await build({ bundle: true, platform: 'node', target: 'node22', format: 'esm', outfile: path.join(f.bin, 'host.mjs'),
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    stdin: { resolveDir: import.meta.dirname, loader: 'ts', contents: `import { managedServe } from '../profileHandoverLauncher.ts';
let received = null;
const phase = await managedServe({ packaged: true, version: '1.2.3' }, process.env.CINDY_HOST_APP_DATA_DIR, 'global',
  process.env.CINDY_HOST_DATA_DIR, async () => { throw new Error('unused'); }, key => { received = key.toString('hex'); });
process.stdout.write(JSON.stringify({ phase, received }));
` } });
  const binding = launcher.managedBinding(f.input);
  const digest = createHash('sha256').update(JSON.stringify([id])).digest('hex');
  writeFileSync(path.join(appData, `.cindy-handover-global-${digest}.json`), JSON.stringify({ started: true }));
  async function start(channel: 'pipe' | 'ignore') {
    const child = spawn(node, ['--disable-sigusr1', path.join(f.bin, 'host.mjs'), 'serve', '--handover-to-host',
      '--managed-handover=start', '--profile-binding=' + binding], { stdio: ['ignore', 'pipe', 'pipe', channel],
      env: { HOME: appData, PATH: process.env.PATH, CINDY_MANAGED_HANDOVER: '1', CINDY_HOST_REGION: 'global',
        CINDY_HOST_APP_DATA_DIR: appData, CINDY_HOST_DATA_DIR: f.source } });
    let output = '';
    let errors = '';
    child.stdout!.on('data', chunk => { output += chunk; });
    child.stderr!.on('data', chunk => { errors += chunk; });
    const closed = once(child, 'close');
    if (channel === 'pipe') await sendCredentialKey(child.stdio[3] as never, key);
    const [code] = await closed;
    return { code, output, errors };
  }
  const keyed = await start('pipe');
  expect(keyed, keyed.errors).toMatchObject({ code: 0 });
  expect(JSON.parse(keyed.output)).toEqual({ phase: 'start', received: key.toString('hex') });
  const alone = await start('ignore');
  expect(alone).toMatchObject({ code: 1, output: '' });
  expect(readFileSync(f.session, 'utf8')).toBe('sealed sign-in');
});
