import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('../../apps/mobile/scripts/maestro-e2e.mjs', import.meta.url));
const first = 'AAAAAAAA-1111-2222-3333-444444444444';
const target = 'BBBBBBBB-1111-2222-3333-444444444444';
const preload = `
  import childProcess from 'node:child_process';
  import fs from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  const exists = fs.existsSync;
  fs.existsSync = path => !String(path).endsWith('.env') && exists(path);
  const spawn = childProcess.spawnSync;
  childProcess.spawnSync = (command, args, options) => {
    if (command === process.execPath && args[0].endsWith('native-e2e-doctor.mjs')) {
      return spawn(command, [...process.execArgv, ...args], options);
    }
    console.log('CALL ' + JSON.stringify([command, ...args]));
    const stdout = command === 'xcrun' && args[1] === 'list' ? process.env.DEVICES : 'version "17.0.1"';
    return { status: args[1] === process.env.FAIL_ACTION ? 1 : 0, stdout, stderr: '' };
  };
  syncBuiltinESMExports();
`;

function run(args, devices = [first, target], failAction = '') {
  const result = spawnSync(process.execPath, [
    '--import', 'data:text/javascript,' + encodeURIComponent(preload), runner,
    '--flow', 'open_session_no_launch.yaml', ...args,
  ], {
    encoding: 'utf8',
    env: {
      HOME: '/synthetic-home', PATH: '', XDT_MOBILE_E2E_EXPO_LAUNCH_DELAY_MS: '0', FAIL_ACTION: failAction,
      DEVICES: devices.map(id => 'iPhone (' + id + ') (Booted)').join('\n'),
    },
  });
  const calls = result.stdout.split('\n').filter(line => line.startsWith('CALL ')).map(line => JSON.parse(line.slice(5)));
  const actions = calls.filter(([command, action, operation]) => command === 'maestro' ? action !== '--version'
    : command === 'adb' || (command === 'xcrun' && operation !== 'list'));
  return { ...result, calls, actions };
}

test('doctor, native launch and Maestro select only the second iOS simulator', () => {
  const result = run(['--udid', target.toLowerCase()]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes('[pass] iOS booted simulator: iPhone (' + target + ')'));
  assert.ok(!result.stdout.includes(first));
  assert.deepEqual(result.actions.map(call => call.slice(0, 4)), [
    ['xcrun', 'simctl', 'terminate', target], ['xcrun', 'simctl', 'launch', target], ['maestro', '--device', target, 'test'],
  ]);
});

test('Expo keeps the same target even without doctor', () => {
  const result = run(['--profile', 'ios-iphone-17-pro-expo-go', '--skip-doctor', '--udid=' + target]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.actions.some(call => call[2] === 'openurl'));
  assert.ok(result.actions.every(call => call.includes(target)));
  assert.deepEqual(result.actions.at(-1).slice(0, 4), ['maestro', '--device', target, 'test']);
});

test('invalid, conflicting and unavailable targets never reach either device', () => {
  for (const args of [['--udid'], ['--udid=booted'], ['--udid', target, '--udid', first],
    ['--platform', 'android', '--udid', target], ['--udid', target], ['--skip-doctor', '--udid', target]]) {
    const result = run(args, [first]);
    assert.equal(result.status, 1, args.join(' '));
    assert.deepEqual(result.actions, []);
  }
});

test('failed probes, ambiguous matches and failed launches stop before Maestro', () => {
  for (const result of [
    run(['--udid', target], [first]),
    run(['--udid', target], [first, target], 'list'),
    run(['--udid', target], [target, target]),
  ]) {
    assert.equal(result.status, 1);
    assert.deepEqual(result.actions, []);
    const failure = result.stdout.split('\n').find(line => line.startsWith('[fail] iOS booted simulator: '));
    assert.ok(failure?.includes(target));
    assert.ok(result.stdout.includes('Open Simulator.app or run xcrun simctl boot <device>'));
    assert.ok(result.stdout.includes('[pass] Expo CLI:'));
    assert.ok(result.stdout.includes('[pass] Maestro CLI:'));
    assert.doesNotMatch(result.stderr, /at checkBootedTarget/);
  }
  const failed = run(['--udid', target], [first, target], 'launch');
  assert.equal(failed.status, 1);
  assert.equal(failed.actions.at(-1)[2], 'launch');
});

test('dry run probes nothing and unpinned iOS and Android retain their commands', () => {
  const dry = run(['--dry-run', '--udid', target]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(dry.calls, []);
  assert.ok(dry.stdout.includes(target));
  for (const platform of ['ios', 'android']) {
    const result = run(['--skip-doctor', '--platform', platform]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.actions[0].slice(0, 4), platform === 'ios'
      ? ['xcrun', 'simctl', 'terminate', 'booted'] : ['adb', 'shell', 'am', 'force-stop']);
    assert.deepEqual(result.actions.at(-1).slice(0, 2), ['maestro', 'test']);
  }
});
