import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DESKTOP_DEV_MAX_OLD_SPACE,
  desktopDevLaunch,
  withDesktopDevNodeOptions,
} from '../shared/desktop-dev-node-options.mjs';

test('retains 12 GiB of inherited headroom for Electron and child processes', () => {
  assert.equal(withDesktopDevNodeOptions({}).NODE_OPTIONS, '--max-old-space-size=12288');
});

test('adds the development heap headroom without dropping inherited options', () => {
  const result = withDesktopDevNodeOptions({ NODE_OPTIONS: '--trace-warnings' });

  assert.equal(
    result.NODE_OPTIONS,
    `--trace-warnings --max-old-space-size=${DESKTOP_DEV_MAX_OLD_SPACE}`,
  );
});

test('preserves an explicit max old-space setting', () => {
  const result = withDesktopDevNodeOptions({
    NODE_OPTIONS: '--max-old-space-size=4096 --trace-warnings',
  });

  assert.equal(result.NODE_OPTIONS, '--max-old-space-size=4096 --trace-warnings');
});

test('does not mutate the parent environment object', () => {
  const input = { NODE_OPTIONS: '' };
  const result = withDesktopDevNodeOptions(input);

  assert.equal(input.NODE_OPTIONS, '');
  assert.notEqual(result, input);
});

test('limits only Forge start and passes through debugging, profile and region arguments', () => {
  const args = ['start', '--inspect-electron', '--', '--isolated=one', '--region=global'];
  const env = { NODE_OPTIONS: '--trace-warnings' };
  const launch = desktopDevLaunch('electron-forge', args, env);
  assert.equal(launch.command, process.execPath);
  assert.equal(launch.args[0], '--max-old-space-size=4096');
  assert.match(launch.args[1].replaceAll('\\', '/'), /@electron-forge\/cli\/dist\/electron-forge\.js$/);
  assert.deepEqual(launch.args.slice(2), args);
  assert.equal(withDesktopDevNodeOptions(env).NODE_OPTIONS, '--trace-warnings --max-old-space-size=12288');
  assert.equal(env.NODE_OPTIONS, '--trace-warnings');
});

test('keeps explicit limits, custom executables and non-start commands untouched', () => {
  for (const [command, args, options] of [
    ['electron-forge', ['start'], '--max-old-space-size=8192'],
    ['electron-forge', ['start'], '--trace-warnings --max_old_space_size 6144'],
    ['electron-forge', ['package'], ''],
    ['custom-forge', ['start'], ''],
  ]) {
    assert.deepEqual(desktopDevLaunch(command, args, { NODE_OPTIONS: options }), { command, args });
  }
});
