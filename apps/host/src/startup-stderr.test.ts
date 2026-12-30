import assert from 'node:assert/strict';
import { spawn, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SENSITIVE_ANTHROPIC_ENV_KEYS } from '@cindy/maker-core';
import { ensureBackgroundHost } from './background.mjs';

const HOST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOST_BASE_ARGS = ['--disable-warning=ExperimentalWarning', '--import', 'tsx', '--import', './src/loaders/register-raw.mjs', 'src/main.ts'];
const SUBPROCESS_TIMEOUT_MS = 180_000;

function nonEmptyLines(text: string): string[] {
  return text.split(/\r?\n/).filter(line => line.length > 0);
}

function readMainLogs(profileDir: string): string {
  const logsDir = path.join(profileDir, 'logs');
  if (!fs.existsSync(logsDir)) return '';
  return fs.readdirSync(logsDir)
    .filter(name => /^main-.*\.log$/.test(name))
    .map(name => fs.readFileSync(path.join(logsDir, name), 'utf8'))
    .join('\n');
}

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

async function occupyLoopbackPort(t: TestContext): Promise<number> {
  const blocker = net.createServer();
  await new Promise<void>((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(0, '127.0.0.1', () => resolve());
  });
  t.after(async () => {
    await new Promise<void>(resolve => blocker.close(() => resolve()));
  });
  const address = blocker.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
}

const SENSITIVE_HOST_ENV_KEYS = new Set(SENSITIVE_ANTHROPIC_ENV_KEYS.map(key => key.toUpperCase()));

function cleanHostEnv(profileDir: string, port: number, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (upper.startsWith('ANTHROPIC_') || upper.startsWith('CINDY_CLI_PROXY_BRIDGE') || SENSITIVE_HOST_ENV_KEYS.has(upper)) delete env[key];
  }
  for (const key of [
    'CINDY_HOST_API', 'CINDY_HOST_INSTANCE', 'CINDY_HOST_OWNER', 'CINDY_HOST_OWNER_KEY',
    'CINDY_PERSONAL_MONITOR_DIR', 'CINDY_PERSONAL_GENERATION',
    'ELECTRON_RUN_AS_NODE', 'NODE_CHANNEL_FD', 'NODE_CHANNEL_SERIALIZATION_MODE',
    'NODE_OPTIONS', 'NODE_PATH',
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
    'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  ]) delete env[key];
  return {
    ...env,
    CINDY_HOST_DATA_DIR: profileDir,
    CINDY_HOST_APP_DATA_DIR: path.join(profileDir, 'app-data'),
    CINDY_HOST_PORT: String(port),
    CINDY_HOST_REGION: 'global',
    ...extra,
  };
}

async function runHostProcess(
  t: TestContext,
  options: {
    profileDir: string;
    port: number;
    cliArgs?: string[];
    preloadPath?: string;
    stderrFile?: string;
    extraEnv?: Record<string, string>;
    destroyStderrOnSpawn?: boolean;
  },
): Promise<{ exitCode: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  const args = [
    ...(options.preloadPath ? ['--import', pathToFileURL(options.preloadPath).href] : []),
    ...HOST_BASE_ARGS,
    ...(options.cliArgs ?? []),
  ];
  const stderrFd = options.stderrFile ? fs.openSync(options.stderrFile, 'w') : null;
  let child: ReturnType<typeof spawn> | undefined;
  try {
    child = spawn(process.execPath, args, {
      cwd: HOST_DIR,
      env: cleanHostEnv(options.profileDir, options.port, options.extraEnv),
      stdio: ['ignore', 'pipe', stderrFd ?? 'pipe'],
      windowsHide: true,
      signal: AbortSignal.timeout(SUBPROCESS_TIMEOUT_MS),
    });
  } finally {
    if (stderrFd !== null) fs.closeSync(stderrFd);
  }
  t.after(() => {
    if (child && child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch {}
    }
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', chunk => { stdout += String(chunk); });
  if (options.destroyStderrOnSpawn) {
    child.stderr?.destroy();
  } else {
    child.stderr?.on('data', chunk => { stderr += String(chunk); });
  }
  const result = await new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child!.once('error', reject);
    child!.once('close', (exitCode, signal) => resolve({ exitCode, signal }));
  });
  if (options.stderrFile) stderr = fs.readFileSync(options.stderrFile, 'utf8');
  return { ...result, stdout, stderr };
}

describe('host startup stderr reporting', { concurrency: 2 }, () => {
  it('writes one EADDRINUSE line to piped stderr and keeps file log on foreground serve', async t => {
    const profileDir = makeTempDir(t, 'cindy-host-stderr-pipe-');
    const port = await occupyLoopbackPort(t);
    const res = await runHostProcess(t, { profileDir, port, cliArgs: ['serve'] });
    assert.equal(res.exitCode, 1);
    assert.equal(res.signal, null);
    const lines = nonEmptyLines(res.stderr);
    assert.deepEqual(lines, [
      `cindy-host failed to listen on 127.0.0.1:${port} (EADDRINUSE): port is already in use; stop the process using it or set CINDY_HOST_PORT to another port.`,
    ]);
    assert.ok(!res.stderr.includes(profileDir));
    assert.ok(!res.stderr.includes('listen EADDRINUSE'));
    assert.match(readMainLogs(profileDir), /cindy-host failed to listen:/);
  });

  it('flushes the listen failure line when stderr is redirected to a file', async t => {
    const rootDir = makeTempDir(t, 'cindy-host-stderr-file-');
    const profileDir = path.join(rootDir, 'profile');
    const stderrFile = path.join(rootDir, 'stderr.txt');
    const port = await occupyLoopbackPort(t);
    const res = await runHostProcess(t, { profileDir, port, stderrFile });
    assert.equal(res.exitCode, 1);
    const lines = nonEmptyLines(res.stderr);
    assert.deepEqual(lines, [
      `cindy-host failed to listen on 127.0.0.1:${port} (EADDRINUSE): port is already in use; stop the process using it or set CINDY_HOST_PORT to another port.`,
    ]);
    assert.match(readMainLogs(profileDir), /cindy-host failed to listen:/);
  });

  it('records the listen failure reason in host-background.log when background start hits an occupied port', async t => {
    const profileDir = makeTempDir(t, 'cindy-host-stderr-bg-');
    const port = await occupyLoopbackPort(t);
    let spawnedChild: ReturnType<typeof spawn> | undefined;
    t.after(() => {
      if (spawnedChild && spawnedChild.exitCode === null && spawnedChild.signalCode === null) {
        try { spawnedChild.kill('SIGKILL'); } catch {}
      }
    });
    await assert.rejects(
      ensureBackgroundHost({
        profile: profileDir,
        command: process.execPath,
        args: HOST_BASE_ARGS,
        cwd: HOST_DIR,
        env: cleanHostEnv(profileDir, port),
        timeoutMs: SUBPROCESS_TIMEOUT_MS,
      }, {
        spawn: (command: string, args: readonly string[], options: SpawnOptions) => {
          spawnedChild = spawn(command, args, options);
          return spawnedChild;
        },
      }),
      /Host exited before readiness/,
    );
    const bgLog = fs.readFileSync(path.join(profileDir, 'host-background.log'), 'utf8');
    const lines = nonEmptyLines(bgLog);
    assert.deepEqual(lines, [
      `cindy-host failed to listen on 127.0.0.1:${port} (EADDRINUSE): port is already in use; stop the process using it or set CINDY_HOST_PORT to another port.`,
    ]);
    assert.match(readMainLogs(profileDir), /cindy-host failed to listen:/);
  });

  it('maps non-whitelisted listen error codes to UNKNOWN without leaking message, paths, or tokens', async t => {
    const rootDir = makeTempDir(t, 'cindy-host-stderr-unknown-');
    const profileDir = path.join(rootDir, 'profile');
    const preloadPath = path.join(rootDir, 'inject-unknown-listen-error.mjs');
    const port = await occupyLoopbackPort(t);
    fs.writeFileSync(preloadPath, [
      "import net from 'node:net';",
      'const origListen = net.Server.prototype.listen;',
      'net.Server.prototype.listen = function (...args) {',
      '  const targetPort = typeof args[0] === "number" ? args[0] : (args[0] && typeof args[0] === "object" ? args[0].port : undefined);',
      '  const targetHost = typeof args[1] === "string" ? args[1] : (args[0] && typeof args[0] === "object" ? args[0].host : undefined);',
      `  if (targetPort === ${port} && targetHost === '127.0.0.1') {`,
      "    const err = Object.assign(new Error('sensitive /secret/path token=tok_do_not_leak'), { code: 'ECUSTOM_UNLISTED' });",
      "    queueMicrotask(() => this.emit('error', err));",
      '    return this;',
      '  }',
      '  return origListen.apply(this, args);',
      '};',
    ].join('\n'));
    const res = await runHostProcess(t, { profileDir, port, cliArgs: ['serve'], preloadPath });
    assert.equal(res.exitCode, 1);
    const lines = nonEmptyLines(res.stderr);
    assert.deepEqual(lines, [`cindy-host failed to listen on 127.0.0.1:${port} (UNKNOWN)`]);
    assert.ok(!res.stderr.includes('ECUSTOM_UNLISTED'));
    assert.ok(!res.stderr.includes('tok_do_not_leak'));
    assert.ok(!res.stderr.includes('/secret/path'));
    assert.match(readMainLogs(profileDir), /cindy-host failed to listen:/);
  });

  it('writes stage and whitelisted code to stderr on discovery failure without leaking paths', async t => {
    const profileDir = makeTempDir(t, 'cindy-host-stderr-discovery-');
    const blockerDir = path.join(profileDir, 'host-endpoint.json');
    fs.mkdirSync(blockerDir, { recursive: true });
    fs.writeFileSync(path.join(blockerDir, 'keep'), 'block-rename');
    const res = await runHostProcess(t, { profileDir, port: 0, cliArgs: ['serve'] });
    assert.equal(res.exitCode, 1);
    const lines = nonEmptyLines(res.stderr);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^cindy-host discovery failed \((?:EPERM|EISDIR|ENOTEMPTY|EACCES)\)$/);
    assert.ok(!res.stderr.includes(profileDir));
    assert.ok(!res.stderr.includes('host-endpoint.json'));
    assert.match(readMainLogs(profileDir), /cindy-host discovery failed:/);
  });

  it('preserves exit code 1 and shutdown logging when process.stderr.write throws', async t => {
    const rootDir = makeTempDir(t, 'cindy-host-stderr-throw-');
    const profileDir = path.join(rootDir, 'profile');
    const preloadPath = path.join(rootDir, 'throw-stderr.mjs');
    const markerPath = path.join(rootDir, 'stderr-attempted.txt');
    const port = await occupyLoopbackPort(t);
    fs.writeFileSync(preloadPath, [
      "import fs from 'node:fs';",
      `const marker = ${JSON.stringify(markerPath)};`,
      'process.stderr.write = () => {',
      "  fs.appendFileSync(marker, 'hit\\n');",
      '  throw new Error("simulated stderr EPIPE");',
      '};',
    ].join('\n'));
    const res = await runHostProcess(t, { profileDir, port, cliArgs: ['serve'], preloadPath });
    assert.equal(res.exitCode, 1);
    assert.equal(res.signal, null);
    assert.equal(nonEmptyLines(res.stderr).length, 0);
    assert.equal(fs.readFileSync(markerPath, 'utf8'), 'hit\n');
    const mainLog = readMainLogs(profileDir);
    assert.match(mainLog, /cindy-host failed to listen:/);
    assert.ok(!mainLog.includes('simulated stderr EPIPE'));
  });

  it('exits 1 without uncaught exception when stderr pipe reader closes before listen failure', async t => {
    const rootDir = makeTempDir(t, 'cindy-host-stderr-epipe-');
    const profileDir = path.join(rootDir, 'profile');
    const preloadPath = path.join(rootDir, 'watch-epipe.mjs');
    const monitorPath = path.join(rootDir, 'uncaught.txt');
    const stderrErrPath = path.join(rootDir, 'stderr-err.txt');
    const port = await occupyLoopbackPort(t);
    fs.writeFileSync(preloadPath, [
      "import fs from 'node:fs';",
      `const monitorPath = ${JSON.stringify(monitorPath)};`,
      `const stderrErrPath = ${JSON.stringify(stderrErrPath)};`,
      "process.on('uncaughtExceptionMonitor', err => {",
      "  const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : String(err);",
      "  fs.appendFileSync(monitorPath, `${code}\\n`);",
      '});',
      "const origEmit = process.stderr.emit;",
      'process.stderr.emit = function (event, ...args) {',
      "  if (event === 'error') {",
      "    const err = args[0];",
      "    const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : String(err);",
      "    fs.appendFileSync(stderrErrPath, `${code}\\n`);",
      '  }',
      '  return origEmit.apply(this, [event, ...args]);',
      '};',
    ].join('\n'));
    const res = await runHostProcess(t, { profileDir, port, cliArgs: ['serve'], preloadPath, destroyStderrOnSpawn: true });
    assert.equal(res.exitCode, 1);
    assert.equal(res.signal, null);
    assert.equal(fs.existsSync(monitorPath), false);
    assert.match(fs.existsSync(stderrErrPath) ? fs.readFileSync(stderrErrPath, 'utf8') : '', /EPIPE/);
    assert.match(readMainLogs(profileDir), /cindy-host failed to listen:/);
  });

  it('exits 1 without uncaught exception when fd 2 is closed after startup', async t => {
    if (process.platform === 'win32') {
      t.skip('Windows process.stderr uses STD_ERROR_HANDLE so fs.closeSync(2) does not close stderr');
      return;
    }
    const rootDir = makeTempDir(t, 'cindy-host-stderr-closed-fd2-');
    const profileDir = path.join(rootDir, 'profile');
    const preloadPath = path.join(rootDir, 'close-fd2.mjs');
    const monitorPath = path.join(rootDir, 'uncaught.txt');
    const port = await occupyLoopbackPort(t);
    fs.writeFileSync(preloadPath, [
      "import fs from 'node:fs';",
      `const monitorPath = ${JSON.stringify(monitorPath)};`,
      "process.on('uncaughtExceptionMonitor', err => {",
      "  const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : String(err);",
      "  fs.appendFileSync(monitorPath, `${code}\\n`);",
      '});',
      'fs.closeSync(2);',
    ].join('\n'));
    const res = await runHostProcess(t, { profileDir, port, cliArgs: ['serve'], preloadPath });
    assert.equal(res.exitCode, 1);
    assert.equal(res.signal, null);
    assert.equal(fs.existsSync(monitorPath), false);
    assert.equal(nonEmptyLines(res.stderr).length, 0);
    assert.match(readMainLogs(profileDir), /cindy-host failed to listen:/);
  });

  it('suppresses startup listen stderr on post-listen EIO while preserving file log and exit code 1', async t => {
    const rootDir = makeTempDir(t, 'cindy-host-stderr-post-listen-');
    const profileDir = path.join(rootDir, 'profile');
    const preloadPath = path.join(rootDir, 'inject-post-listen-eio.mjs');
    fs.writeFileSync(preloadPath, [
      "import net from 'node:net';",
      'const origListen = net.Server.prototype.listen;',
      'let injected = false;',
      'net.Server.prototype.listen = function (...args) {',
      '  const targetPort = typeof args[0] === "number" ? args[0] : (args[0] && typeof args[0] === "object" ? args[0].port : undefined);',
      '  const targetHost = typeof args[1] === "string" ? args[1] : (args[0] && typeof args[0] === "object" ? args[0].host : undefined);',
      '  const ret = origListen.apply(this, args);',
      "  if (!injected && targetPort === 0 && targetHost === '127.0.0.1') {",
      '    injected = true;',
      "    this.once('listening', () => {",
      '      setImmediate(() => {',
      "        this.emit('error', Object.assign(new Error('runtime socket eio'), { code: 'EIO' }));",
      '      });',
      '    });',
      '  }',
      '  return ret;',
      '};',
    ].join('\n'));
    const res = await runHostProcess(t, { profileDir, port: 0, cliArgs: ['serve'], preloadPath });
    assert.equal(res.exitCode, 1);
    assert.equal(res.signal, null);
    assert.equal(nonEmptyLines(res.stderr).length, 0);
    assert.match(readMainLogs(profileDir), /cindy-host failed to listen: runtime socket eio/);
  });
});
