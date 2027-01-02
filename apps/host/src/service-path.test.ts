import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { AuthAdapter } from '@cindy/maker-core';
import { restoreServicePath, withServicePath } from './service-path.js';

const SERVICE = '/usr/bin:/bin:/usr/sbin:/sbin';
const posix = { skip: process.platform === 'win32', timeout: 30_000 };

function fixture(t: TestContext, profile: string) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'cindy-service-path-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(path.join(home, '.profile'), profile);
  return { home, env: { PATH: SERVICE, SHELL: '/bin/sh', HOME: home } as NodeJS.ProcessEnv };
}

function hasExecutable(filePath: string): boolean {
  try { fs.accessSync(filePath, fs.constants.X_OK); return true; } catch { return false; }
}

function groupAlive(pid: number): boolean {
  try { process.kill(-pid, 0); return true; } catch { return false; }
}

async function until(read: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!read()) {
    if (Date.now() > deadline) assert.fail('timed out');
    await new Promise(resolve => setImmediate(resolve));
  }
}

test('a service started with system directories only gets the login shell PATH and nothing else', posix, async t => {
  const { env } = fixture(t, 'echo greeting\nexport FIXTURE_SECRET=from-profile\nexport PATH="/fixture/node/bin:relative:$PATH"\necho bye\n');
  const before = { ...env };
  await restoreServicePath(env, 'linux');
  const directories = env.PATH!.split(':');
  assert.ok(directories.includes('/fixture/node/bin'), env.PATH);
  assert.ok(!directories.includes('relative'));
  assert.deepEqual({ ...env, PATH: SERVICE }, before);
});

test('the PATH is used even when the profile leaves something running', posix, async t => {
  const { env, home } = fixture(t, 'export PATH="/fixture/node/bin:$PATH"\nsleep 20 &\necho $! > "$HOME/pid"\n');
  t.after(() => { try { process.kill(Number(fs.readFileSync(path.join(home, 'pid'), 'utf8')), 'SIGKILL'); } catch { } });
  await restoreServicePath(env, 'linux', 15_000);
  assert.ok(env.PATH!.split(':').includes('/fixture/node/bin'), env.PATH);
});

test('a shell that is slow to log out does not keep the service running', posix, async t => {
  const { env, home } = fixture(t, `export PATH="/fixture/node/bin:$PATH"\ntrap 'sleep 20' EXIT\n`);
  const script = path.join(home, 'read.mjs');
  fs.writeFileSync(script, `import { restoreServicePath } from ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, 'service-path.ts')).href)};
await restoreServicePath(process.env, 'linux', 15_000);
process.stdout.write(process.env.PATH);`);
  const started = Date.now();
  const child = spawnSync(process.execPath, [...process.execArgv.filter(value => !value.startsWith('--test')), script], { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 25_000 });
  assert.ok(child.stdout.split(':').includes('/fixture/node/bin'), child.stderr);
  assert.ok(Date.now() - started < 18_000);
});

test('a login shell that hangs, fails or is missing keeps the service PATH', posix, async t => {
  const hanging = fixture(t, 'echo $$ > "$HOME/pid"\nsleep 20\n');
  await restoreServicePath(hanging.env, 'linux', 1_500);
  assert.equal(hanging.env.PATH, SERVICE);
  const pid = path.join(hanging.home, 'pid');
  if (fs.existsSync(pid)) await until(() => !groupAlive(Number(fs.readFileSync(pid, 'utf8'))));

  const failing = fixture(t, 'exit 3\n');
  await restoreServicePath(failing.env, 'linux');
  assert.equal(failing.env.PATH, SERVICE);

  const missing = { PATH: SERVICE, SHELL: path.join(hanging.home, 'no-shell') };
  await restoreServicePath(missing, 'linux');
  assert.equal(missing.PATH, SERVICE);
});

test('an inherited user PATH and Windows are left alone without starting a shell', async t => {
  const { env, home } = fixture(t, 'echo started > "$HOME/started"\n');
  for (const [value, platform] of [[`/fixture/user/bin:${SERVICE}`, 'darwin'], ['C:\\Windows', 'win32']] as const) {
    env.PATH = value;
    await restoreServicePath(env, platform);
    assert.equal(env.PATH, value);
  }
  assert.equal(fs.existsSync(path.join(home, 'started')), false);
});

test('an engine waits for the PATH before it reads its environment, and showing its sign-in state does not', async () => {
  let ready!: () => void;
  const events: string[] = [];
  const adapter = { async getState() { events.push('engine'); return { authenticated: true }; } } as unknown as AuthAdapter;
  const waits = withServicePath(adapter, new Promise<void>(resolve => { ready = () => { events.push('path'); resolve(); }; }));
  assert.deepEqual(await waits.peekState!(), { authenticated: true });
  assert.deepEqual(events.splice(0), ['engine']);
  const waiting = waits.getState();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, []);
  ready();
  assert.deepEqual(await waiting, { authenticated: true });
  assert.deepEqual(events, ['path', 'engine']);
  assert.equal(withServicePath(adapter, undefined), adapter);

  const peekEvents: string[] = [];
  const peekable = {
    async getState() { peekEvents.push('strict'); return { authenticated: true }; },
    async peekState() { peekEvents.push('peek'); return { authenticated: true }; },
  } as unknown as AuthAdapter;
  const wrappedPeekable = withServicePath(peekable, Promise.resolve());
  await wrappedPeekable.peekState!();
  await wrappedPeekable.getState();
  assert.deepEqual(peekEvents, ['peek', 'strict']);
});

for (const [shell, rcFile] of [['/bin/tcsh', '.tcshrc'], ['/bin/csh', '.cshrc']] as const) {
  test(`${path.posix.basename(shell)} restores PATH from ${rcFile} and .login, and succeeds without .login`,
    { skip: process.platform === 'win32' || !hasExecutable(shell), timeout: 30_000 }, async t => {
      const home = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'cindy-service-path-csh-')));
      t.after(() => fs.rmSync(home, { recursive: true, force: true }));
      fs.writeFileSync(path.join(home, rcFile), 'setenv PATH "/fixture/csh-rc/bin:$PATH"\n');
      fs.writeFileSync(path.join(home, '.login'), 'setenv PATH "/fixture/csh-login/bin:$PATH"\n');
      const withLogin: NodeJS.ProcessEnv = { PATH: SERVICE, SHELL: shell, HOME: home };
      await restoreServicePath(withLogin, 'linux');
      const withLoginDirs = withLogin.PATH!.split(':');
      assert.ok(withLoginDirs.includes('/fixture/csh-rc/bin'), withLogin.PATH);
      assert.ok(withLoginDirs.includes('/fixture/csh-login/bin'), withLogin.PATH);

      fs.rmSync(path.join(home, '.login'));
      const withoutLogin: NodeJS.ProcessEnv = { PATH: SERVICE, SHELL: shell, HOME: home };
      await restoreServicePath(withoutLogin, 'linux');
      const withoutLoginDirs = withoutLogin.PATH!.split(':');
      assert.ok(withoutLoginDirs.includes('/fixture/csh-rc/bin'), withoutLogin.PATH);
      assert.ok(!withoutLoginDirs.includes('/fixture/csh-login/bin'), withoutLogin.PATH);
    });
}

test('tcsh and csh are invoked with -ic instead of -ilc so login PATH recovery works without system csh', posix, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'cindy-service-path-fake-csh-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const name of ['tcsh', 'csh'] as const) {
    const home = path.join(root, `home-${name}`);
    fs.mkdirSync(home);
    const fakeShell = path.join(root, name);
    fs.writeFileSync(fakeShell, [
      '#!/bin/sh',
      'if [ "$1" = "-ilc" ] || [ "$1" != "-ic" ]; then',
      '  echo "Unknown option: $1" >&2',
      '  exit 1',
      'fi',
      'printf "%s" "$2" > "$HOME/cmd"',
      `printf '__CINDY_PATH__/fixture/fake-${name}/bin:%s__CINDY_PATH__' "$PATH"`,
      '',
    ].join('\n'));
    fs.chmodSync(fakeShell, 0o755);
    const env: NodeJS.ProcessEnv = { PATH: SERVICE, SHELL: fakeShell, HOME: home };
    await restoreServicePath(env, 'linux');
    assert.ok(env.PATH!.split(':').includes(`/fixture/fake-${name}/bin`), env.PATH);
    const cmd = fs.readFileSync(path.join(home, 'cmd'), 'utf8');
    assert.ok(cmd.startsWith('if (-r ~/.login) source ~/.login\n'), cmd);
    assert.ok(cmd.includes(`printf '__CINDY_PATH__%s__CINDY_PATH__' "$PATH"`), cmd);
  }
});
