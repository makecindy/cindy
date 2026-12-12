import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { Instance } from './aqua-registration.mts';

export type ObservedHost = Instance & { owner: string; ready: boolean };
export type Observation = {
  domain: string | null; loaded: boolean; launches: number; host: ObservedHost | null;
  endpointPresent: boolean; ownerLocked: boolean; processCount: number; lastExit: number | null;
};

export interface Controller {
  sample(): Promise<Observation>;
  now(): number;
  wait(): Promise<void>;
  expectRestart(original: Instance, domain: string | null, launches: number): void;
  restarted(next: Instance): void;
  crash(original: Instance): Promise<void>;
  stop(original: Instance): Promise<{ stopping: boolean }>;
  disable(): Promise<void>;
}

function blocked(reason: string): never { throw Object.assign(new Error(reason), { blocked: true }); }

function storage(path: string) {
  const stat = fs.lstatSync(path, { bigint: true });
  assert(stat.isFile() && fs.realpathSync(path) === path);
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
}

export function ownerRows(dbPath: string, hostId: string, desktopId: string, markerKind: 'session' | 'tag' = 'session') {
  assert.notEqual(hostId, desktopId);
  const original = storage(dbPath);
  const query = markerKind === 'tag'
    ? 'SELECT count(*) AS n FROM task_tags WHERE name=?'
    : 'SELECT count(*) AS n FROM sessions WHERE id=?';
  return (expectedHost: 0 | 1, expectedDesktop: 0 | 1) => {
    assert.equal(storage(dbPath), original);
    const reader = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const read = reader.prepare(query);
      assert.equal(read.get(hostId)?.n, expectedHost, 'Unexpected Host marker count');
      assert.equal(read.get(desktopId)?.n, expectedDesktop, 'Unexpected Desktop marker count');
      assert.equal(storage(dbPath), original);
    } finally { reader.close(); }
  };
}

export async function verifyLifecycle(c: Controller, deadline: number, owner: string,
  compete: (original: Instance) => Promise<void>, readAfterCrash: () => void) {
  async function sample() {
    if (c.now() >= deadline) blocked('Controller deadline elapsed');
    const s = await c.sample();
    if (c.now() >= deadline) blocked('Controller observation expired');
    return s;
  }
  async function until(accept: (s: Observation) => boolean) {
    for (;;) {
      const s = await sample();
      if (accept(s)) return s;
      await c.wait();
    }
  }
  function live(s: Observation) {
    assert(s.domain && s.loaded && s.host?.ready && s.host.owner === owner && s.endpointPresent && s.ownerLocked
      && s.host.pid > 1 && s.host.started && s.host.instanceId && s.processCount > 0, 'Owner runtime not ready');
    return s.host;
  }
  const first = await sample();
  const initial = live(first);
  await until(s => !s.domain);
  const relogin = await until(s => !!s.domain && s.domain !== first.domain && !!s.host?.ready);
  const original = live(relogin);
  assert(initial.instanceId !== original.instanceId && initial.started !== original.started);
  await compete(original);
  const ready = await sample();
  assert.deepEqual(live(ready), original);
  c.expectRestart(original, ready.domain, ready.launches);
  await c.crash(original);
  const restart = await until(s => !!s.host?.ready && s.host.instanceId !== original.instanceId);
  const next = live(restart);
  assert.equal(restart.domain, relogin.domain);
  assert(restart.lastExit === 42 && restart.launches === ready.launches + 1
    && next.started !== original.started && next.pid !== original.pid, 'No abnormal launch transition');
  c.restarted(next);
  readAfterCrash();
  assert.equal((await c.stop(next)).stopping, true, 'Target did not acknowledge stop');
  function stopped(s: Observation) {
    assert(s.domain === restart.domain && s.loaded && s.launches === restart.launches, 'Service restarted or removed');
    return !s.host && !s.endpointPresent && !s.ownerLocked && s.processCount === 0 && s.lastExit === 0;
  }
  await until(stopped);
  const untilTime = c.now() + 60_000;
  while (c.now() < untilTime) {
    await c.wait();
    assert(stopped(await sample()));
  }
  await c.disable();
  const empty = await sample();
  assert(!empty.loaded && !empty.endpointPresent && !empty.host && !empty.ownerLocked && !empty.processCount);
  await until(s => !s.domain);
  const disabled = await until(s => !!s.domain && s.domain !== restart.domain);
  assert(!disabled.loaded && !disabled.endpointPresent && !disabled.host && !disabled.ownerLocked && !disabled.processCount);
}
