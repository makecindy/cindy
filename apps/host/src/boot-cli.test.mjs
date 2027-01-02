import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const PROCESS_TIMEOUT_MS = 120_000;
const TEST_TIMEOUT_MS = 3 * PROCESS_TIMEOUT_MS + 30_000;
const hostDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function runHostCli(t, args, region) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-cli-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return new Promise(resolve => {
    execFile(process.execPath, ['--import', 'tsx', '--import', './src/loaders/register-raw.mjs', 'src/main.ts', ...args], {
      cwd: hostDir,
      env: { ...process.env, HOME: home, CINDY_HOST_DATA_DIR: path.join(home, 'profile'), CINDY_HOST_REGION: region },
      encoding: 'utf8',
      timeout: PROCESS_TIMEOUT_MS,
    }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
  });
}

test('help stays available when CINDY_HOST_REGION holds a value the Host rejects', { timeout: TEST_TIMEOUT_MS }, async t => {
  const overview = await runHostCli(t, ['--help'], 'invalid');
  const topic = await runHostCli(t, ['help', 'status'], 'invalid');
  const flag = await runHostCli(t, ['status', '--help'], 'invalid');
  for (const result of [overview, topic, flag]) {
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /Invalid Cindy region|\n\s+at /);
  }
  assert.match(overview.stdout, /^Cindy Host runs Cindy on this computer without the desktop app\./);
  assert.match(overview.stdout, /\nRun the Host\n/);
  assert.match(overview.stdout, /Run 'cindy-host help <command>' or 'cindy-host <command> --help' for details\.\n$/);
  assert.equal(topic.stdout.split('\n')[0], 'cindy-host status: Show sign-in and process status');
  assert.equal(flag.stdout, topic.stdout);
});

test('commands report the Host region error instead of a stack when CINDY_HOST_REGION is not cn or global', { timeout: TEST_TIMEOUT_MS }, async t => {
  const cases = [[['status'], 'invalid'], [['status', '--json'], 'invalid'], [['status'], 'dev']];
  const results = [];
  for (const [args, region] of cases) results.push(await runHostCli(t, args, region));
  for (const [index, result] of results.entries()) {
    const received = cases[index][1];
    assert.equal(result.code, 1, result.stderr);
    assert.equal(result.stdout, '');
    assert.ok(result.stderr.split('\n').includes(`cindy-host: CINDY_HOST_REGION must be "cn" or "global"; received "${received}"`), result.stderr);
    assert.doesNotMatch(result.stderr, /Invalid Cindy region|\n\s+at /);
  }
});
