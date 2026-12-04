import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, realpathSync, rmdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const HANDOFF_TEST_ARG = '--host-handoff-test';
export const HANDOFF_ISOLATED_ARG = '--isolated=host-handoff';
export const HANDOFF_INSTANCE_ARG = '--host-handoff-instance=';
export const HANDOFF_CLEANUP_ENV = 'CINDY_TEST_HANDOFF_CLEANUP';

// Keep these adjacent so ps's flat command line can match the exact path, including spaces.
export function handoffElectronArgs(profile, launchId) {
  return ['--use-mock-keychain', '--user-data-dir=' + profile, HANDOFF_INSTANCE_ARG + launchId];
}

export function handoffSourceBinary(checkout) {
  return path.join(checkout, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
}

export function commandHasHandoffArgs(command, profile, launchId) {
  return command.endsWith(' ' + handoffElectronArgs(profile, launchId).join(' '));
}

export function readHandoffProcess(pid) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0, 'Expected one Desktop browser PID');
  let receipt;
  try {
    receipt = execFileSync('ps', ['-p', String(pid), '-ww', '-o', 'lstart=', '-o', 'command='], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
    }).trim();
  } catch (error) {
    if (error.status === 1 && !error.stdout?.trim() && !error.stderr?.trim()) return null;
    throw error;
  }
  if (!receipt) return null;
  const match = receipt.match(/^(\w{3} \w{3} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4}) +([^\n]+)$/);
  assert.ok(match, 'Could not establish the Desktop process start time and command');
  return { pid, started: match[1], command: match[2] };
}

export function sameHandoffProcess(expected, observed) {
  return observed !== null && expected.pid === observed.pid
    && expected.started === observed.started && expected.command === observed.command;
}

export function handoffLaunchId(argv) {
  const args = argv.filter(arg => arg.startsWith(HANDOFF_INSTANCE_ARG));
  const id = args[0]?.slice(HANDOFF_INSTANCE_ARG.length);
  assert.ok(args.length === 1 && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id), 'Desktop handoff requires a fresh launch ID');
  return id;
}

export function isHandoffCheckout(checkout) {
  return path.basename(checkout) === 'checkout'
    && path.basename(path.dirname(checkout)).startsWith('cindy-host-handoff-checkout-');
}

// Source Forge builds have checkout-wide state. Give the fixture its own
// checkout and serialize coordinators before any build or log write.
export function reserveHandoffCheckout(checkout, { cleanup = false } = {}) {
  const parent = path.dirname(checkout);
  assert.ok(isHandoffCheckout(checkout) && realpathSync(checkout) === checkout,
    'Desktop handoff requires a dedicated cindy-host-handoff-checkout-*/checkout');
  const state = lstatSync(parent);
  assert.ok(state.isDirectory() && state.uid === process.getuid?.() && (state.mode & 0o077) === 0,
    'Desktop handoff checkout parent must be private and owned');
  for (const relative of ['node_modules', 'apps', 'apps/desktop', 'apps/desktop/.vite',
    'apps/desktop/node_modules', 'apps/desktop/node_modules/.vite', 'apps/desktop/.env']) {
    const location = path.join(checkout, relative);
    if (!lstatSync(location, { throwIfNoEntry: false })) continue;
    assert.ok(realpathSync(location).startsWith(checkout + path.sep),
      'Desktop handoff build paths must stay inside its dedicated checkout');
  }
  // Cleanup is scoped by launch ID and only signals its app; it must be able to
  // run while the launcher is still supervising the borrowed PTY.
  if (cleanup) return;
  const reservation = path.join(parent, 'launch-in-progress');
  try {
    mkdirSync(reservation, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error('Desktop handoff checkout is already reserved; use a fresh dedicated checkout after an interrupted launch');
  }
  process.once('exit', () => rmdirSync(reservation));
}

export function assertHandoffBrowserAllowed(env = process.env) {
  assert.notEqual(env.CINDY_TEST_HEADLESS_ONLY, '1',
    'CINDY_TEST_HEADLESS_ONLY forbids starting test Electron or Chromium');
}

export function assertHandoffGuiAllowed(env = process.env) {
  assertHandoffBrowserAllowed(env);
  assert.equal(env.CINDY_TEST_ALLOW_GUI, '1',
    'Desktop handoff requires CINDY_TEST_ALLOW_GUI=1 in an authorized isolated macOS session');
}

export function handoffDesktopProfile(env = process.env) {
  assertHandoffGuiAllowed(env);
  // The native E2E and its generated scenarios create this owned root via mkdtemp.
  const home = env.HOME;
  assert.ok(home && path.isAbsolute(home), 'Desktop handoff requires a temporary HOME');
  const root = path.dirname(home);
  assert.ok(path.basename(home) === 'home' && home === path.join(root, 'home')
    && /^cindy-host-codex-e2e-[A-Za-z0-9]+$/.test(path.basename(root))
    && path.dirname(root) === realpathSync(os.tmpdir()),
  'Desktop handoff HOME must be inside the fixture mkdtemp root');
  const state = lstatSync(root);
  assert.ok(state.isDirectory() && state.uid === process.getuid?.() && (state.mode & 0o077) === 0,
    'Desktop handoff requires a private, owned fixture root');
  assert.ok(lstatSync(home).isDirectory(), 'Desktop handoff requires a real temporary HOME');
  let profile = home;
  for (const part of ['Library', 'Application Support', 'CindyGlobal-dev2-host-handoff']) {
    profile = path.join(profile, part);
    const entry = lstatSync(profile, { throwIfNoEntry: false });
    assert.ok(!entry || entry.isDirectory(), 'Desktop handoff profile must not traverse a symlink or file');
  }
  return profile;
}

export function handoffRestartProfile(argv, env = process.env) {
  if (!argv.includes(HANDOFF_TEST_ARG)) return null;
  assert.equal(process.platform, 'darwin', 'Desktop handoff targets macOS');
  assert.deepEqual(argv.filter(arg => arg === '--isolated' || arg.startsWith('--isolated=')),
    [HANDOFF_ISOLATED_ARG]);
  assert.ok(argv.includes('--region=global') && !argv.includes('--local')
    && !argv.includes('--preserve-running') && !argv.includes('--shared')
    && !argv.some(arg => arg.startsWith('--replace-running-root='))
    && !env.XDT_USER_DATA_DIR,
  'Desktop handoff requires the launcher-derived Global test profile');
  assert.ok(argv.includes('--kill-only')
    || (argv.includes('--isolated-auth') && argv.includes('--reuse-terminal') && argv.includes('--wait-ready')),
  'Desktop handoff requires isolated auth and the authorized session terminal');
  return handoffDesktopProfile(env);
}
