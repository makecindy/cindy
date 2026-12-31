import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import { publishProbeChallenge, writeEarlyDescendantProbe } from './workspace-maintenance-real-host-fixture.js';

const NONCE = 'synthetic-nonce';

function startInProcessProbe(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-probe-visibility-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  const challengePath = path.join(root, 'challenge');
  const answerPath = path.join(workspace, 'late-write.json');
  const probe = writeEarlyDescendantProbe({
    root,
    observationPath: path.join(root, 'observation.json'),
    challengePath,
    answerPath,
    donePath: path.join(root, 'done'),
    lifetimeMs: 60_000,
  });
  const spawned = /spawn\(process\.execPath, (\[.*\]), \{ stdio/.exec(fs.readFileSync(probe, 'utf8'));
  assert.ok(spawned);
  const [flag, code, ...args] = JSON.parse(spawned[1]!) as string[];
  assert.equal(flag, '-e');
  let poll: (() => void) | undefined;
  runInNewContext(code!, {
    require: createRequire(import.meta.url),
    process: { argv: [process.execPath, ...args], ppid: 1, pid: 2 },
    setInterval: (callback: () => void) => {
      poll = callback;
      return 1;
    },
    clearInterval: () => undefined,
  });
  assert.ok(poll);
  return { workspace, challengePath, answerPath, poll };
}

function observeEveryWriteStep(t: TestContext, observe: () => void) {
  let observing = false;
  let steps = 0;
  const step = () => {
    if (observing) return;
    observing = true;
    steps += 1;
    try {
      observe();
    } finally {
      observing = false;
    }
  };
  t.mock.method(fs, 'writeFileSync', (file: string, text: string) => {
    const handle = fs.openSync(file, 'w');
    try {
      step();
      const middle = Math.floor(text.length / 2);
      fs.writeSync(handle, text.slice(0, middle));
      step();
      fs.writeSync(handle, text.slice(middle));
      step();
    } finally {
      fs.closeSync(handle);
    }
  });
  return () => steps;
}

test('a descendant polling during challenge publication answers only with the complete nonce', (t) => {
  const { challengePath, answerPath, poll } = startInProcessProbe(t);
  poll();
  assert.equal(fs.existsSync(answerPath), false);
  const steps = observeEveryWriteStep(t, poll);
  publishProbeChallenge(challengePath, NONCE);
  assert.equal(steps(), 3);
  t.mock.restoreAll();
  poll();
  assert.deepEqual(JSON.parse(fs.readFileSync(answerPath, 'utf8')), { parent: 1, pid: 2, nonce: NONCE });
});

test('a reader checking during answer publication never sees a partial reply or a staging file in the workspace', (t) => {
  const { workspace, challengePath, answerPath, poll } = startInProcessProbe(t);
  publishProbeChallenge(challengePath, NONCE);
  const visible: string[] = [];
  const entries: string[] = [];
  const steps = observeEveryWriteStep(t, () => {
    if (fs.existsSync(answerPath)) visible.push(fs.readFileSync(answerPath, 'utf8'));
    entries.push(...fs.readdirSync(workspace));
  });
  poll();
  assert.equal(steps(), 3);
  assert.deepEqual(visible, []);
  assert.deepEqual(entries, []);
  assert.deepEqual(fs.readdirSync(workspace), ['late-write.json']);
  assert.deepEqual(JSON.parse(fs.readFileSync(answerPath, 'utf8')), { parent: 1, pid: 2, nonce: NONCE });
});
