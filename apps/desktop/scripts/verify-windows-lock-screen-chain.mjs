import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const script = fileURLToPath(import.meta.url);
const desktop = path.resolve(path.dirname(script), '..');
const prefix = '[lock-screen-chain]';
const options = parse(process.argv.slice(2));
const hostName = 'cindy-windows-desktop-host.exe';
const inputName = 'cindy-windows-desktop-input.exe';
const addonName = 'cindy-windows-desktop-host.node';

function parse(argv) {
  const result = { lock: false, keep: false, check: false, timeout: 600, source: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === '--lock') result.lock = true;
    else if (value === '--keep') result.keep = true;
    else if (value === '--check') result.check = true;
    else if (value === '--source') {
      result.source = argv[++index];
      if (!result.source) throw new Error('--source requires a directory');
    } else if (value === '--timeout') {
      result.timeout = Number(argv[++index]);
      if (!Number.isFinite(result.timeout) || result.timeout <= 0)
        throw new Error('--timeout requires a positive number of seconds');
    }
    else if (value === '--help' || value === '-h') result.help = true;
    else throw new Error(`Unknown argument: ${value}`);
  }
  return result;
}

function usage() {
  console.log(`Usage: node ${path.relative(process.cwd(), script) || script} [--lock] [--keep] [--timeout <seconds>] [--source <helper-dir>]

Verifies the real Windows lock-screen input chain against the native service.
Without --lock it verifies installation, probe and the SYSTEM input pipe while unlocked.
With --lock it also locks the workstation, opens the SYSTEM input pipe on the secure desktop,
sends one Shift key press and waits for the workstation to be unlocked.
With --check it only stages the helpers and reports status and lock state.`);
}

function line(message) {
  console.log(`${prefix} ${message}`);
}

function describe(error) {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function run(binary, args, options = {}) {
  const result = spawnSync(binary, args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 180_000,
    maxBuffer: 1024 * 1024,
    ...options,
  });
  assert.ifError(result.error);
  return result;
}

function status(host) {
  const result = run(host, ['--status']);
  return result.status === 0 ? result.stdout.trim() : `exit ${result.status}`;
}

function lockState(input) {
  const result = run(input, ['--lock-state']);
  return result.status === 0 ? result.stdout.trim() : `exit ${result.status}`;
}

async function defaultSource() {
  const candidates = [
    process.env.CINDY_LOCK_SCREEN_HELPERS,
    path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Cindy', 'resources', 'tools', 'remote-desktop'),
    path.join(desktop, 'out', 'Cindy-win32-x64', 'resources', 'tools', 'remote-desktop'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    const files = [hostName, inputName, addonName].map((name) => path.join(candidate, name));
    const present = await Promise.all(
      files.map((file) =>
        fs.access(file).then(
          () => true,
          () => false,
        ),
      ),
    );
    if (present.every(Boolean)) return candidate;
  }
  throw new Error('Cannot find the native helpers; pass --source <helper-dir>');
}

async function stage(source) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-lock-screen-chain-'));
  const helper = path.join(root, 'resources', 'tools', 'remote-desktop');
  try {
    await fs.mkdir(helper, { recursive: true });
    for (const name of [hostName, inputName])
      await fs.copyFile(path.join(source, name), path.join(helper, name));
  } catch (error) {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  return {
    root,
    host: path.join(helper, hostName),
    input: path.join(helper, inputName),
    addon: path.join(source, addonName),
  };
}

function relaunchWithElectron() {
  if (path.basename(process.execPath).toLowerCase() === 'electron.exe') return;
  const electron = require('electron');
  const child = spawnSync(electron, [script, ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    windowsHide: false,
  });
  assert.ifError(child.error);
  process.exit(child.status ?? 1);
}

async function open(native, host, init) {
  return native.DesktopConnection.open(host, JSON.stringify(init));
}

async function pressShift(connection) {
  const response = await connection.request(
    JSON.stringify([
      { kind: 'key', code: 'ShiftLeft', down: true },
      { kind: 'key', code: 'ShiftLeft', down: false },
    ]),
  );
  assert.equal(response.trim(), 'ok');
}

async function waitForUnlock(input, seconds) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (lockState(input) === 'unlocked') return true;
    await sleep(2_000);
  }
  return false;
}

async function main() {
  if (options.help) {
    usage();
    return;
  }
  assert.equal(process.platform, 'win32', 'This verification requires Windows');
  relaunchWithElectron();
  assert.ok(process.versions.electron, 'This verification must run inside Electron');
  assert.equal(
    path.basename(process.execPath).toLowerCase(),
    'electron.exe',
    'The service authorizes electron.exe for this development installation',
  );
  const source = options.source ? path.resolve(options.source) : await defaultSource();
  const artifacts = await stage(source);
  let serviceMayExist = false;
  let verified = false;
  let cleanupFailure;
  try {
    line(`helpers: ${source}`);
    line(`staged: ${artifacts.root}`);
    const before = status(artifacts.host);
    line(`status before install: ${before}`);
    if (options.check) {
      line(`lock state: ${lockState(artifacts.input)}`);
      verified = true;
      return;
    }
    assert.notEqual(before, 'ready', 'Stop the existing service before running this verification');
    line(`installing the development service for pid ${process.pid}; approve the Windows prompt`);
    serviceMayExist = true;
    const install = run(
      artifacts.host,
      ['--elevate-install', String(process.pid), '--development'],
      { timeout: 150_000 },
    );
    const cancelled = /error elevate-launch 1223\b/.test(install.stdout + install.stderr);
    if (cancelled) serviceMayExist = false;
    assert.equal(install.status, 0, install.stdout + install.stderr);
    line(`status after install: ${status(artifacts.host)}`);
    assert.equal(status(artifacts.host), 'ready');
    const native = require(artifacts.addon);
    const probe = await open(native, artifacts.host, { mode: 'probe' });
    probe.close();
    line('probe pipe: ready');
    const input = await open(native, artifacts.host, { mode: 'input' });
    await pressShift(input);
    line('SYSTEM input pipe while unlocked: ok');
    input.close();
    if (options.lock) {
      assert.equal(lockState(artifacts.input), 'unlocked');
      line('locking the workstation; enter the PIN or password locally to finish the test');
      const locked = run(artifacts.input, ['--lock-screen']);
      assert.equal(locked.status, 0, locked.stdout + locked.stderr);
      await sleep(1_500);
      assert.equal(lockState(artifacts.input), 'locked');
      line('lock state: locked');
      const secure = await open(native, artifacts.host, { mode: 'input' });
      line('SYSTEM input pipe on the secure desktop: ready');
      await pressShift(secure);
      line('SYSTEM input on the secure desktop: ok');
      secure.close();
      const unlocked = await waitForUnlock(artifacts.input, options.timeout);
      line(`workstation unlocked: ${unlocked ? 'yes' : 'timeout'}`);
      if (!unlocked) throw new Error('Timed out waiting for the workstation to be unlocked');
    } else {
      line('unlocked verification complete; rerun with --lock to cover the secure desktop');
    }
    verified = true;
  } finally {
    if (options.keep) {
      line(`helpers kept at ${artifacts.root}`);
    } else {
      let removed = !serviceMayExist;
      if (serviceMayExist) {
        line('removing the development service; approve the Windows prompt');
        try {
          const remove = run(artifacts.host, ['--elevate-uninstall'], { timeout: 150_000 });
          removed = remove.status === 0;
          if (removed) {
            try {
              line(`status after uninstall: ${status(artifacts.host)}`);
            } catch (error) {
              line(`status after uninstall: unavailable (${describe(error)})`);
            }
          } else {
            cleanupFailure = new Error(`uninstall failed: ${remove.stdout}${remove.stderr}`);
          }
        } catch (error) {
          cleanupFailure = error;
        }
      }
      if (removed) {
        try {
          await fs.rm(artifacts.root, { recursive: true, force: true });
        } catch (error) {
          cleanupFailure = error;
          line(`could not remove ${artifacts.root}`);
        }
      } else {
        line(`helpers kept at ${artifacts.root}`);
      }
    }
    if (cleanupFailure) {
      line(`FAIL cleanup: ${describe(cleanupFailure)}`);
      if (serviceMayExist) line(`retry uninstall: ${artifacts.host} --elevate-uninstall`);
      line(`staged files: ${artifacts.root}`);
      process.exitCode = 1;
    } else if (verified) {
      line(options.check
        ? (options.keep ? 'PASS (check only; helpers kept)' : 'PASS (check only)')
        : (options.keep ? 'PASS (helpers and development service kept)' : 'PASS'));
    }
  }
}

main().catch((error) => {
  console.error(`${prefix} FAIL ${describe(error)}`);
  process.exit(1);
});
