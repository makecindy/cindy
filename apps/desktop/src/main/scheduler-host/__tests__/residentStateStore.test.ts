import { describe, expect, it, beforeEach, afterEach } from 'vitest';

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { ResidentStateStore, RESIDENT_STATE_MAX_BYTES, STATE_CODE_TOO_LARGE } from '../resident-state-store';

// 真实生产入口:desktop 装配(index.desktop.ts)传入 userData 子目录;此处以临时目录
// 验证同一实现。tier: integration(真实文件系统原子写与隔离)。
describe('ResidentStateStore', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-state-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('set then read round-trips a value through the per-schedule file', () => {
    const store = new ResidentStateStore(dir);
    store.set('sched-1', 'offset', 42);
    expect(store.read('sched-1')).toEqual({ offset: 42 });
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'sched-1.json'), 'utf8')) as Record<string, unknown>;
    expect(raw).toEqual({ offset: 42 });
  });

  it('reads of missing schedules or keys report found=false instead of throwing', () => {
    const store = new ResidentStateStore(dir);
    expect(store.read('nope')).toEqual({});
    store.set('sched-1', 'cursor', 'a');
    store.set('sched-1', 'void', null);
    const state = store.read('sched-1');
    expect(Object.prototype.hasOwnProperty.call(state, 'cursor')).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(state, 'absent')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(state, 'void')).toBe(true);
  });

  it('set overwrites prior values and preserves sibling keys', () => {
    const store = new ResidentStateStore(dir);
    store.set('sched-1', 'a', 1);
    store.set('sched-1', 'b', { deep: [1, 2] });
    store.set('sched-1', 'a', 2);
    expect(store.read('sched-1')).toEqual({ a: 2, b: { deep: [1, 2] } });
  });

  it('isolates schedules: one automation cannot observe another state', () => {
    const store = new ResidentStateStore(dir);
    store.set('sched-a', 'secret', 'x');
    expect(store.read('sched-b')).toEqual({});
    store.set('sched-b', 'secret', 'y');
    expect(store.read('sched-a')).toEqual({ secret: 'x' });
    expect(fs.existsSync(path.join(dir, 'sched-a.json'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'sched-b.json'))).toBe(true);
  });

  it('rejects unsafe schedule ids instead of escaping the state dir', () => {
    const store = new ResidentStateStore(dir);
    for (const bad of ['../escape', 'a/b', 'a\\b', '..', '.', 'x\x00y', '']) {
      expect(() => store.set(bad, 'k', 1)).toThrowError(/schedule id/i);
    }
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('rejects values that cannot be serialized', () => {
    const store = new ResidentStateStore(dir);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => store.set('sched-1', 'k', circular)).toThrowError(/serializ/i);
    expect(() => store.set('sched-1', 'k', 1n)).toThrowError(/serializ/i);
    expect(fs.existsSync(path.join(dir, 'sched-1.json'))).toBe(false);
  });

  it('rejects writes that would exceed the 256KB cap and leaves the prior file intact', () => {
    const store = new ResidentStateStore(dir);
    store.set('sched-1', 'keep', 'v');
    const blob = 'x'.repeat(RESIDENT_STATE_MAX_BYTES);
    expect(() => store.set('sched-1', 'blob', blob)).toThrowError(
      expect.objectContaining({ code: STATE_CODE_TOO_LARGE }),
    );
    expect(store.read('sched-1')).toEqual({ keep: 'v' });
  });

  it('rejects corrupt state files on read instead of silently resetting (design: 拒绝而非清零)', () => {
    fs.writeFileSync(path.join(dir, 'sched-1.json'), '{corrupt', 'utf8');
    const store = new ResidentStateStore(dir);
    expect(() => store.read('sched-1')).toThrowError(expect.objectContaining({ code: 'STATE_CORRUPT' }));
  });
});
