import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { recordedCutoverScope, recordedFileIdentity } from '../host-cutover-launch';
import { recoveryFailure, recoveryMessage, recoveryStage } from '../handoverFailureCore';
import { linuxCutoverPaths, publishLinuxRetirement } from '../linuxCutoverBinding';
import { initLogger } from '../logger';
import { sendCredentialKey } from '../managedCredentialKey';
import { describeProfileCheck, formatProfileCheck, type ProfileCheck } from '../managedProfileCheckCore';
import * as launcher from '../profileHandoverLauncher';
import { createRoutineHandoverGate } from '../maker-ipc/v1RoutineHandoverCore';

const windows = process.platform === 'win32';
const posix = it.skipIf(windows);
const inPlace = it.skipIf(process.platform === 'linux');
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
  vi.restoreAllMocks();
  launcher.postponeManagedSwitch();
  await rm(appData, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

function installed(host: string, platform: 'win32' | 'darwin' | 'linux' = windows ? 'win32' : 'darwin') {
  const resources = path.join(appData, 'app', 'Resources');
  const bin = path.join(resources, 'cindy-host', 'bin');
  const desktop = path.join(appData, 'app', ...(windows ? ['Cindy.exe'] : platform === 'linux' ? ['Cindy'] : ['MacOS', 'Cindy']));
  mkdirSync(bin, { recursive: true });
  mkdirSync(path.dirname(desktop), { recursive: true });
  writeFileSync(desktop, 'desktop fixture');
  if (windows) copyFileSync(execPath, path.join(bin, 'node.exe'), constants.COPYFILE_FICLONE);
  else writeFileSync(path.join(bin, 'node'), `#!/bin/sh\nexec '${execPath}' "$@"\n`, { mode: 0o755 });
  writeFileSync(path.join(bin, 'host.mjs'), host);
  writeFileSync(path.join(resources, 'cindy-host', 'release.json'), JSON.stringify({
    version: '1.2.3', platform, arch: process.arch, region: 'global' }));
  const { source } = linuxCutoverPaths(appData, 'global');
  mkdirSync(path.join(source, 'safe-storage'), { recursive: true });
  const session = path.join(source, 'safe-storage', 'auth-session.enc');
  writeFileSync(session, 'sealed sign-in');
  process.execPath = desktop;
  return { resources, bin, source, session, desktop,
    input: { source, appData, region: 'global' as const, version: '1.2.3', platform } };
}

function recordSwitch(source: string) {
  const file = path.join(source, 'handover-reboot.sqlite');
  writeFileSync(file, '', { mode: 0o600 });
  chmodSync(file, 0o600);
  const id = randomBytes(24).toString('hex');
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE transport_close(id,boot,scope,identity,owner,generation)');
    db.prepare('INSERT INTO transport_close VALUES(?,?,?,?,?,?)').run(id, 'darwin:fixture', recordedCutoverScope(source),
      recordedFileIdentity(file, 1n, false), owner.dataOwnerId, owner.generation);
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

function answering(...answers: string[]) {
  const seen = path.join(appData, 'checks.jsonl');
  const host = `import { appendFileSync, readFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: process.argv.slice(2), pid: process.pid }) + '\\n');
const asked = readFileSync(${JSON.stringify(seen)}, 'utf8').split('\\n').length - 2;
const answers = ${JSON.stringify(answers)};
const answer = answers[Math.min(asked, answers.length - 1)];
if (answer === 'hang') setInterval(() => {}, 1_000);
else process.stdout.write(answer, () => process.exit(answer.startsWith('crash') ? 3 : 0));
`;
  const checks = (): Array<{ args: string[]; pid: number }> => existsSync(seen)
    ? readFileSync(seen, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  return { host, checks };
}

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

it.skipIf(windows || process.getuid?.() === 0).each([
  [['--password-store=basic', '--password-store=gnome-libsecret'], '--password-store=gnome-libsecret'],
  [['--password-store=somewhere-else'], undefined],
  [[], undefined],
])('the Linux Host opens the keyring the desktop was started with, and so does the reopened desktop: %j', async (args, store) => {
  const f = installed('', 'linux');
  const paths = linuxCutoverPaths(appData, 'global');
  const starts = path.join(appData, 'starts');
  const program = path.join(f.bin, 'host.mjs');
  writeFileSync(path.join(f.resources, 'app.asar'), '');
  copyFileSync(execPath, path.join(f.bin, 'node'), constants.COPYFILE_FICLONE);
  chmodSync(path.join(f.bin, 'node'), 0o755);
  writeFileSync(f.desktop, `#!/bin/sh\necho "$@" >> '${starts}'\nprintf '{"error":"unavailable"}'\n`);
  chmodSync(f.desktop, 0o755);
  mkdirSync(path.join(f.source, '.dev-instances'), { mode: 0o700 });
  const boot = path.join(appData, 'boot');
  writeFileSync(boot, 'linux:' + randomUUID());
  publishLinuxRetirement(paths, f.source, readFileSync(boot, 'utf8'), 'fixture', 1);
  await build({ bundle: true, platform: 'node', target: 'node22', format: 'esm', outfile: program,
    define: { __CINDY_HOST_RELEASE__: JSON.stringify({ version: '1.2.3', region: 'global' }) },
    banner: { js: `import { createRequire as forBundle } from 'node:module'; const require = forBundle(import.meta.url);
Object.defineProperty(process, 'platform', { value: 'linux' });` },
    stdin: { resolveDir: import.meta.dirname, loader: 'ts', contents: `
import { readFileSync } from 'node:fs';
import { enterManagedDesktop, managedServe } from '../profileHandoverLauncher.ts';
import { configureLinuxDesktop } from '../../../../host/src/credentials/linux-codec.ts';
import { bundledLinuxDesktopProcess } from '../../../../host/src/credentials/linux-desktop-process.ts';
import { createCredentialStore } from '../../../../host/src/credentials/store.mjs';
configureLinuxDesktop(bundledLinuxDesktopProcess());
const unused = async () => { throw new Error('unused'); };
if (process.argv[2] === 'serve') {
  const target = process.env.CINDY_HOST_DATA_DIR;
  await managedServe({ packaged: true, version: '1.2.3' }, process.env.CINDY_HOST_APP_DATA_DIR, 'global', target,
    async () => ({ machine: 'c'.repeat(64), boot: readFileSync(${JSON.stringify(boot)}, 'utf8') }), unused, unused);
  await createCredentialStore({ userDataDir: target }).catch(() => {});
  process.exit(1);
}
process.execPath = ${JSON.stringify(f.desktop)};
await enterManagedDesktop(${JSON.stringify(f.input)}, ${JSON.stringify(f.resources)}, async () => () => {});
` } });
  const open = async (expected: string[]) => {
    writeFileSync(starts, '');
    const desktop = spawn(execPath, [program, ...args], { stdio: 'inherit',
      env: { HOME: appData, PATH: appData, XDG_CURRENT_DESKTOP: 'KDE', DISPLAY: ':0', NODE_NO_WARNINGS: '1',
        CINDY_HOST_PASSWORD_STORE: 'kwallet5' } });
    expect(await once(desktop, 'close')).toEqual([0, null]);
    const started = await vi.waitFor(() => {
      const lines = readFileSync(starts, 'utf8').split('\n').filter(Boolean).map(line => line.split(' '));
      expect(lines).toHaveLength(expected.length);
      return lines;
    }, { timeout: 20_000 });
    expect(started.map(([first]) => first)).toEqual(expected);
    for (const start of started) expect(start.filter(arg => arg.startsWith('--password-store'))).toEqual(store ? [store] : []);
  };
  await open(['--profile-handover-result=REBOOT']);
  writeFileSync(boot, 'linux:' + randomUUID());
  await open(['--cindy-credential-helper', '--profile-handover-result=OFFLINE']);
}, 60_000);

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

it('the check before the switch reads the bundled Host answer and leaves the switch ready', async () => {
  const { source } = linuxCutoverPaths(appData, 'global');
  const refused: ProfileCheck = { ok: false, operation: 'scan-profile', stage: 'entry', code: 'UNKNOWN', kind: 'socket', path: path.join(source, 'owners', 'a', 'x') };
  const host = answering('log line\n' + formatProfileCheck({ ok: true }) + 'later line\n', formatProfileCheck(refused));
  const f = installed(host.host);
  const readKey = vi.fn(() => key);
  expect(await launcher.enterManagedDesktop(f.input, f.resources, verify, undefined, undefined, credential(readKey))).toBe('retire');
  expect(host.checks()).toEqual([]);
  expect(await Promise.all([launcher.checkManagedRetirement(), launcher.checkManagedRetirement()])).toEqual([{ ok: true }, { ok: true }]);
  expect(host.checks()).toHaveLength(1);
  expect(host.checks()[0].args).toContain('--managed-handover=check');
  expect(await launcher.checkManagedRetirement()).toEqual(refused);
  expect(launcher.hasManagedRetirement()).toBe(true);
  expect(readKey).not.toHaveBeenCalled();
  expect(existsSync(path.join(f.source, 'handover-reboot.sqlite'))).toBe(false);
  expect(launcher.requestManagedRetirement(owner)).toBe(true);
  expect(await launcher.checkManagedRetirement()).toBeUndefined();
  expect(host.checks()).toHaveLength(2);
});

it.each([
  ['answers with something else', 'ready\n', 'answer'],
  ['answers with a broken result', '\ncindy-profile-check {"ok":false,"path":"/private"}\n', 'answer'],
  ['names a kind nobody knows',
    '\ncindy-profile-check {"ok":false,"operation":"scan-profile","stage":"entry","code":"UNKNOWN","kind":"/private"}\n', 'answer'],
  ['fails after its answer', 'crash\ncindy-profile-check {"ok":true}\n', 'answer'],
  ['never answers', 'hang', 'timeout'],
])('a Host that %s counts as not passed', async (_, answer, stage) => {
  const host = answering(answer);
  const f = installed(host.host);
  await launcher.enterManagedDesktop(f.input, f.resources, verify, undefined, undefined, credential(() => key));
  expect(await launcher.checkManagedRetirement(answer === 'hang' ? 3_000 : undefined))
    .toEqual({ ok: false, operation: 'check-profile', stage, code: 'UNKNOWN', kind: 'unknown' });
  const [{ pid }] = host.checks();
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow('ESRCH'));
});

it('a Host that cannot start counts as not passed', async () => {
  const f = installed(answering('unused').host);
  await launcher.enterManagedDesktop(f.input, f.resources, verify, undefined, undefined, credential(() => key));
  await rm(path.join(f.bin, windows ? 'node.exe' : 'node'));
  expect(await launcher.checkManagedRetirement())
    .toEqual({ ok: false, operation: 'check-profile', stage: 'start', code: 'UNKNOWN', kind: 'unknown' });
});

it('after a check that did not pass this run stays on Desktop and the next start tries again', async () => {
  const host = answering(formatProfileCheck({ ok: false, operation: 'scan-profile', stage: 'entry', code: 'UNKNOWN', kind: 'socket' }),
    formatProfileCheck({ ok: true }));
  const f = installed(host.host);
  const start = () => launcher.enterManagedDesktop(f.input, f.resources, verify, undefined, undefined, credential(() => key));
  expect(await start()).toBe('retire');
  expect((await launcher.checkManagedRetirement())?.ok).toBe(false);
  expect(launcher.managedSwitchPostponed()).toBe(false);
  launcher.postponeManagedSwitch();
  expect(launcher.managedSwitchPostponed()).toBe(true);
  expect(launcher.hasManagedRetirement()).toBe(false);
  expect(launcher.requestManagedRetirement(owner)).toBe(false);
  expect(launcher.pendingManagedRetirement(f.source, owner)).toBeUndefined();
  expect(await launcher.checkManagedRetirement()).toBeUndefined();
  expect(host.checks()).toHaveLength(1);
  expect(existsSync(path.join(f.source, 'handover-reboot.sqlite'))).toBe(false);
  expect(readFileSync(f.session, 'utf8')).toBe('sealed sign-in');

  expect(await start()).toBe('retire');
  expect(launcher.managedSwitchPostponed()).toBe(false);
  expect(await launcher.checkManagedRetirement()).toEqual({ ok: true });
  expect(launcher.requestManagedRetirement(owner)).toBe(true);
});

posix('a computer that does not switch in place never runs the check', async () => {
  expect(await launcher.checkManagedRetirement()).toBeUndefined();
  const host = answering(formatProfileCheck({ ok: true }));
  const f = installed(host.host);
  recordSwitch(f.source);
  expect(await launcher.enterManagedDesktop(f.input, f.resources, verify, undefined, undefined, credential(() => key))).toBe('coordinate');
  await vi.waitFor(() => expect(host.checks()).toHaveLength(1));
  expect(await launcher.checkManagedRetirement()).toBeUndefined();
  expect(host.checks().flatMap(({ args }) => args)).not.toContain('--managed-handover=check');
});

it.each(['VERIFY', 'OFFLINE'])('a switch stopped as %s by an unknown entry names it on screen and keeps its path out of the output', async stage => {
  const socket = path.join(linuxCutoverPaths(appData, 'global').source, 'owners', 'a', 'private-name');
  const host = answering(formatProfileCheck({ ok: false, operation: 'scan-profile', stage: 'entry', code: 'UNKNOWN', kind: 'socket', path: socket }),
    formatProfileCheck({ ok: true }));
  const f = installed(host.host);
  const written = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const stopped = () => launcher.enterManagedDesktop(f.input, f.resources, verify, stage, undefined, credential(() => key)).catch(error => error);
  const message = (error: never) => recoveryMessage(error, name => name).split('\n\n');
  expect(message(await stopped() as never)).toEqual(
    ['profileHandover.ENTRY_REFUSED', socket, 'profileHandover.ENTRY_REFUSED_HELP', `[PH-${stage}]`]);
  const output = written.mock.calls.join('');
  expect(output).toContain('operation=scan-profile stage=entry code=UNKNOWN kind=socket');
  expect(output).not.toContain('private-name');
  written.mockClear();
  expect(message(await stopped() as never)).toEqual([
    stage === 'VERIFY' ? 'profileHandover.HANDOVER_UNVERIFIED' : 'profileHandover.HOST_OFFLINE', `[PH-${stage}]`]);
  expect(written).not.toHaveBeenCalled();
});

inPlace('the real Host refuses a profile without touching it and the desktop log says why', async () => {
  const f = installed('');
  if (!windows) {
    copyFileSync(execPath, path.join(f.bin, 'node'), constants.COPYFILE_FICLONE);
    chmodSync(path.join(f.bin, 'node'), 0o755);
  }
  const host = (file: string) => here('../../../../host/' + file);
  const release = { version: '1.2.3', region: 'global', platform: process.platform, arch: process.arch, modules: process.versions.modules };
  writeFileSync(path.join(f.bin, 'host.mjs'), `globalThis.__CINDY_HOST_RELEASE__ = ${JSON.stringify(release)};
const { register } = await import(${JSON.stringify(pathToFileURL(createRequire(host('package.json')).resolve('tsx/esm/api')).href)});
register();
await import(${JSON.stringify(host('src/loaders/register-raw.mjs'))});
await import(${JSON.stringify(host('src/main.ts'))});
`);
  const link = path.join(f.source, 'owners', 'a', 'private-name');
  mkdirSync(path.dirname(link), { recursive: true });
  const snapshot = () => ['.', ...readdirSync(f.source, { recursive: true }) as string[]].sort().map(name => {
    const { ino, mode, size, mtimeNs, ctimeNs } = lstatSync(path.join(f.source, name), { bigint: true });
    return [name, ino, mode, size, mtimeNs, ctimeNs].map(String);
  });
  const enter = () => launcher.enterManagedDesktop(f.input, f.resources, verify, undefined, undefined, credential(() => key));
  const healthy = snapshot();
  expect(await enter()).toBe('retire');
  expect(await launcher.checkManagedRetirement(120_000)).toEqual({ ok: true });
  expect(snapshot()).toEqual(healthy);

  symlinkSync(path.join(f.source, 'safe-storage'), link, 'junction');
  const before = snapshot();
  const logs = path.join(appData, 'desktop-logs');
  initLogger({ isDev: false, level: 'info', logDir: logs });
  const checked = vi.fn(() => launcher.checkManagedRetirement(120_000));
  const hint = vi.fn(() => true);
  const gate = createRoutineHandoverGate({
    handingOver: launcher.hasManagedRetirement, working: async () => [], ownerRoot: () => path.join(f.source, 'owners', 'a'),
    waiting: async () => [], check: checked, retire: () => { launcher.requestManagedRetirement(owner); },
    postpone: launcher.postponeManagedSwitch, hint, show: () => false, notify: () => false, onShowable: () => () => {},
  });
  await gate.signedIn();
  expect(await checked.mock.results[0].value).toMatchObject({ ok: false, path: link });
  expect(hint).toHaveBeenCalledOnce();
  expect(launcher.managedSwitchPostponed()).toBe(true);
  expect(snapshot()).toEqual(before);
  await vi.waitFor(() => expect(logged()).toContain(describeProfileCheck(
    { ok: false, operation: 'scan-profile', stage: 'entry', code: 'UNKNOWN', kind: 'link' })), { timeout: 10_000 });
  expect(logged()).not.toContain('private-name');

  function logged() {
    return (existsSync(logs) ? readdirSync(logs, { recursive: true }) as string[] : [])
      .filter(name => lstatSync(path.join(logs, name)).isFile()).map(name => readFileSync(path.join(logs, name), 'utf8')).join('\n');
  }
}, 180_000);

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
  process.env.CINDY_HOST_DATA_DIR, async () => { throw new Error('unused'); }, key => { received = key.toString('hex'); },
  async () => { throw new Error('unused'); });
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
