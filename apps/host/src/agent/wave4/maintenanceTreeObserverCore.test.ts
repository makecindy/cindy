import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { prepareTreeObservation } from '../../maintenance-observer.js';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { watchReleaseProbe, writeFakeTreeObserverHelper } from '../../test-support/fake-tree-observer.js';
import { createHelperBinaryTreeObserver } from './maintenanceTreeObserverCore.js';

const hostDir = fileURLToPath(new URL('../../../', import.meta.url));
const probeEntry = fileURLToPath(new URL('../../test-support/maintenance-release-probe.ts', import.meta.url));
const posixFixture = process.platform === 'win32' && 'fake observer helper is a POSIX shell script';

function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-tree-observer-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const helperBin = writeFakeTreeObserverHelper(root);
  const markers = path.join(root, 'markers');
  fs.mkdirSync(markers, { mode: 0o700 });
  const hold = path.join(root, 'hold');
  fs.mkdirSync(hold, { mode: 0o700 });
  const baseEnv: NodeJS.ProcessEnv = { ...process.env };
  delete baseEnv.NODE_TEST_CONTEXT;
  return { t, root, helperBin, markers, hold, baseEnv };
}

async function observeFakeTree(
  f: ReturnType<typeof fixture>,
  mode: string,
  timing: { exitDrainMs?: number } = {},
) {
  const observation = prepareTreeObservation();
  const lostReasons: string[] = [];
  const observer = createHelperBinaryTreeObserver(f.helperBin, 'external-helper', timing);
  const observed = await observer.spawnObserved({
    command: '/usr/bin/true',
    args: [],
    spawnOptions: { env: { ...f.baseEnv, FAKE_MODE: mode, FAKE_HOLD: f.hold }, stdio: ['pipe', 'ignore', 'ignore'] },
    observation,
    timeoutMs: 10_000,
    onRootExit() {},
    onObservationLost(reason) { lostReasons.push(reason); },
  });
  f.t.after(() => observed.dispose());
  observation.bindSuspended({
    observerId: observation.observerId,
    rootMember: 0,
    host: { pid: observed.hostPid, startedAtMs: 1, executablePath: '/usr/bin/true', instanceId: randomUUID() },
    resume() {},
    abandonSuspended() {},
  });
  observed.onBound(observation);
  assert.ok(observed.child.stdin);
  observed.child.stdin.end('bound\n');
  const started = performance.now();
  const sealed = await observation.completion;
  return { sealed, exited: observation.exited, lostReasons, elapsedMs: performance.now() - started };
}

test('an observer helper that exits before its control pipe drains is judged only by a complete final record', { skip: posixFixture }, async context => {
  const f = fixture(context);
  await context.test('helper reaped before a split tree_empty record arrives still seals the tree', async () => {
    const result = await observeFakeTree(f, 'exit-first-split');
    assert.deepEqual({ sealed: result.sealed, exited: result.exited, lost: result.lostReasons }, { sealed: true, exited: true, lost: [] });
  });
  await context.test('a final record without its newline is incomplete evidence', async () => {
    const result = await observeFakeTree(f, 'no-newline');
    assert.deepEqual({ sealed: result.sealed, lost: result.lostReasons }, { sealed: false, lost: ['observer_incomplete_final_record'] });
  });
  await context.test('a missing final record is lost when the pipe closes', async () => {
    const result = await observeFakeTree(f, 'missing-tail');
    assert.deepEqual({ sealed: result.sealed, lost: result.lostReasons }, { sealed: false, lost: ['observer_pipe_closed_before_tree_empty'] });
  });
  await context.test('a record that parses to a non-object is lost instead of crashing the supervisor', async () => {
    const result = await observeFakeTree(f, 'null-tail');
    assert.deepEqual({ sealed: result.sealed, lost: result.lostReasons }, { sealed: false, lost: ['malformed_observer_event'] });
  });
  await context.test('a corrupt final record is lost', async () => {
    const result = await observeFakeTree(f, 'corrupt-tail');
    assert.deepEqual({ sealed: result.sealed, lost: result.lostReasons }, { sealed: false, lost: ['malformed_observer_event'] });
  });
  await context.test('a pipe that never closes after the helper exits fails within the drain bound', async () => {
    const result = await observeFakeTree(f, 'never-closes', { exitDrainMs: 400 });
    assert.equal(result.sealed, false);
    assert.match(result.lostReasons.join(','), /^helper_exited_without_closing_observer_pipe:0$/);
    assert.ok(result.elapsedMs < 5_000, `lost after ${result.elapsedMs}ms`);
  });
});

test('a failed observer startup abandons its unreleased Host through the private release channel', { skip: posixFixture, timeout: 60_000 }, async context => {
  const f = fixture(context);
  for (const [mode, timeoutMs, error] of [
    ['lost-before-spawn', 10_000, /lost before spawn: fake_lost/],
    ['silent', 1_500, /lost before spawn: observer_spawn_timeout/],
  ] as const) {
    await context.test(mode, async () => {
      const nonce = randomUUID();
      const probe = await watchReleaseProbe();
      f.t.after(() => probe.close());
      const observation = prepareTreeObservation();
      const observer = createHelperBinaryTreeObserver(f.helperBin, 'external-helper');
      const attempt = observer.spawnObserved({
        command: process.execPath,
        args: ['--import', 'tsx', probeEntry],
        spawnOptions: {
          cwd: hostDir,
          env: {
            ...f.baseEnv,
            FAKE_MODE: mode,
            CINDY_TEST_RELEASE_PROBE_DIR: f.markers,
            CINDY_TEST_RELEASE_PROBE_NONCE: nonce,
            CINDY_TEST_RELEASE_PROBE_PORT: probe.port,
            CINDY_TEST_RELEASE_PROBE_OBSERVER: observation.observerId,
          },
          stdio: ['ignore', 'ignore', 'inherit'],
        },
        observation,
        timeoutMs,
        onRootExit() {},
      });
      const failure = await attempt.then(() => null, (reason: Error) => reason.message);
      assert.match(String(failure), error);
      const exited = await probe.exited(f.markers, 15_000);
      assert.deepEqual({ exited, live: observation.live }, { exited: { nonce, exit: { code: 1 } }, live: false });
    });
  }
});
