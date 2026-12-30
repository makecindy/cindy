import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import {
  watchRelayHandoverReturn,
  writeRelayHandover,
  type RelayHandoverPhase,
  type RelayHandoverWatch,
} from '../../../desktop/src/main/device-link/selfHostedRelayHandoverCore.js';

const roots: string[] = [];
after(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function setUp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-return-watch-'));
  roots.push(root);
  const file = path.join(root, 'relay', 'host-handover.json');
  const changes: Array<(name: string | null) => void> = [];
  const failures: Array<() => void> = [];
  const retries: Array<{ run: () => void; attempt: number; cancelled: boolean }> = [];
  const lock = { free: true };
  let closed = 0;
  const watch: RelayHandoverWatch = (directory, changed, failed) => {
    assert.equal(directory, path.dirname(file));
    changes.push(changed);
    failures.push(failed);
    return { close() { closed += 1; } };
  };
  const write = (handoverId: string, phase: RelayHandoverPhase) => writeRelayHandover(file, { version: 1, handoverId, owner: 'synthetic-owner',
    phase, desktopInstance: 'synthetic-desktop', hostInstance: phase === 'released' ? null : 'synthetic-host', updatedAt: 1 });
  const options = {
    watch,
    lockFree: () => lock.free,
    later(run: () => void, attempt: number) {
      const retry = { run, attempt, cancelled: false };
      retries.push(retry);
      return () => { retry.cancelled = true; };
    },
  };
  const tick = () => {
    const due = retries.splice(0).filter(retry => !retry.cancelled);
    due.forEach(retry => retry.run());
    return due.length;
  };
  return { file, options, lock, retries, tick, write, change: (name: string | null) => changes.forEach(changed => changed(name)),
    fail: () => failures.forEach(failed => failed()), closed: () => closed };
}

test('resumes once, only for its own handover marked returned, and ignores other files, phases and handovers', () => {
  const w = setUp();
  w.write('first', 'released');
  let returned = 0;
  watchRelayHandoverReturn(w.file, 'first', () => { returned += 1; }, w.options);
  w.write('first', 'host-running');
  w.change('host-handover.json');
  w.write('other', 'returned');
  w.change(null);
  assert.equal(returned, 0);
  w.write('first', 'returned');
  w.change('unrelated.json');
  assert.equal(returned, 0);
  w.change('host-handover.json');
  w.change('host-handover.json');
  assert.equal(returned, 1);
  assert.equal(w.closed(), 1);
});

test('a handover already returned before watching resumes at once, and a stopped watch never resumes', () => {
  const early = setUp();
  early.write('first', 'returned');
  let returned = 0;
  watchRelayHandoverReturn(early.file, 'first', () => { returned += 1; }, early.options);
  assert.equal(returned, 1);

  const stopped = setUp();
  stopped.write('first', 'host-running');
  let late = 0;
  const stop = watchRelayHandoverReturn(stopped.file, 'first', () => { late += 1; }, stopped.options);
  stop();
  stopped.write('first', 'returned');
  stopped.change('host-handover.json');
  assert.equal(late, 0);
  assert.equal(stopped.closed(), 1);
});

test('a failing watcher checks the record one last time and closes', () => {
  const w = setUp();
  w.write('first', 'host-running');
  let returned = 0;
  watchRelayHandoverReturn(w.file, 'first', () => { returned += 1; }, w.options);
  w.write('first', 'returned');
  w.fail();
  assert.equal(returned, 1);
  assert.equal(w.closed(), 1);

  const quiet = setUp();
  quiet.write('first', 'host-running');
  watchRelayHandoverReturn(quiet.file, 'first', () => { returned += 1; }, quiet.options);
  quiet.fail();
  quiet.write('first', 'returned');
  quiet.change('host-handover.json');
  assert.equal(returned, 1);
  assert.equal(quiet.closed(), 1);
});

test('a return seen before Host releases the relay lock waits for the lock, and a stopped watch drops the pending retry', () => {
  const w = setUp();
  w.write('first', 'host-running');
  let returned = 0;
  watchRelayHandoverReturn(w.file, 'first', () => { returned += 1; }, w.options);
  w.lock.free = false;
  w.write('first', 'returned');
  w.change('host-handover.json');
  assert.equal(returned, 0);
  assert.equal(w.tick(), 1);
  assert.equal(returned, 0);
  assert.deepEqual(w.retries.map(retry => retry.attempt), [1]);
  w.change('host-handover.json');
  assert.equal(w.retries.filter(retry => !retry.cancelled).length, 1);
  w.lock.free = true;
  assert.equal(w.tick(), 1);
  assert.equal(returned, 1);
  assert.equal(w.closed(), 1);
  assert.equal(w.tick(), 0);

  const stopped = setUp();
  stopped.write('first', 'returned');
  stopped.lock.free = false;
  let late = 0;
  const stop = watchRelayHandoverReturn(stopped.file, 'first', () => { late += 1; }, stopped.options);
  stop();
  stopped.lock.free = true;
  assert.equal(stopped.tick(), 0);
  assert.equal(late, 0);
});
