import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterEach, expect, it, vi } from 'vitest';
import { loadWithRenderTiming } from './renderTiming';
import { startStallWork, timedStallWork } from './stallWork';

type Scheduled = (...args: unknown[]) => unknown;

afterEach(() => {
  vi.unstubAllGlobals();
});

function setup() {
  const microtasks: (() => void)[] = [];
  const queue = vi.fn((task: () => void) => { microtasks.push(task); });
  vi.stubGlobal('queueMicrotask', queue);
  const scheduled: Scheduled[] = [];
  const node = {};
  const scheduler = {
    unstable_scheduleCallback: (_priority: unknown, task: Scheduled, _options?: unknown): unknown => {
      scheduled.push(task);
      return node;
    },
  };
  let now = 0;
  const work = startStallWork(() => now);
  return { microtasks, queue, scheduled, node, scheduler, work, spend: (ms: number) => { now += ms; } };
}

it('reports render time as unknown when the renderer does not pick up the timed entry or timing cannot be installed', () => {
  const { queue, scheduler, work } = setup();
  expect(work.take()!.react_render).toBeNaN();
  loadWithRenderTiming(scheduler, () => 'renderer');
  expect(work.take()!.react_render).toBeNaN();
  expect(loadWithRenderTiming(Object.freeze({ ...scheduler }), () => queueMicrotask)).toBe(queue);
  expect(work.take()!.react_render).toBeNaN();
  loadWithRenderTiming(scheduler, () => queueMicrotask);
  expect(work.take()!.react_render).toBe(0);
  work.stop();
});

it('times scheduled renders, their continuations and synchronous renders once each', () => {
  const { microtasks, queue, scheduled, node, scheduler, work, spend } = setup();
  const renderer = loadWithRenderTiming(scheduler, () => {
    const queueRender = queueMicrotask;
    return { queueRender, schedule: (task: Scheduled) => scheduler.unstable_scheduleCallback(3, task) };
  });
  expect(globalThis.queueMicrotask).toBe(queue);

  const buildList = timedStallWork('home_build', () => spend(30));
  const finish = vi.fn(() => { spend(200); return null; });
  expect(renderer.schedule(() => { spend(100); buildList(); return finish; })).toBe(node);
  const continuation = scheduled[0]!(false) as Scheduled;
  spend(1000);
  expect(continuation(true)).toBeNull();
  expect(finish).toHaveBeenCalledWith(true);
  renderer.queueRender(() => spend(50));
  globalThis.queueMicrotask(() => spend(7));
  microtasks.splice(0).forEach(run => run());

  expect(work.take()).toMatchObject({ react_render: 350, home_build: 30 });
  work.stop();
});

it('restores the global when loading the renderer fails', () => {
  const { queue, scheduler, work } = setup();
  const failure = new Error('load failed');
  expect(() => loadWithRenderTiming(scheduler, () => { throw failure; })).toThrow(failure);
  expect(globalThis.queueMicrotask).toBe(queue);
  work.stop();
});

it('routes only the production renderer through the timed entry', () => {
  const require = createRequire(import.meta.url);
  const config = require('../../metro.config.js') as {
    resolver: { resolveRequest(context: object, name: string, platform: string): { filePath: string } };
  };
  const root = require.resolve('react-native/package.json').replace(/package\.json$/, '');
  const shim = `${root}Libraries/Renderer/shims/ReactFabric.js`;
  expect(readFileSync(shim, 'utf8')).toContain("require('../implementations/ReactFabric-prod')");
  const resolveRequest = vi.fn((_context: object, name: string) => ({ type: 'sourceFile', filePath: name }));
  const context = { dev: false, originModulePath: shim, resolveRequest };
  const resolve = (name: string) => config.resolver.resolveRequest(context, name, 'ios').filePath;
  expect(resolve('../implementations/ReactFabric-prod')).toBe(require.resolve('./timedReactFabric.js'));
  expect(resolve('../implementations/ReactFabric-dev')).toBe('../implementations/ReactFabric-dev');
  expect(resolve('react-native/Libraries/Renderer/implementations/ReactFabric-prod'))
    .toBe('react-native/Libraries/Renderer/implementations/ReactFabric-prod');
});
