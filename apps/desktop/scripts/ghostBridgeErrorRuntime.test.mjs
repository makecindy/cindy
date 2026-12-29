import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { test } from 'vitest';

const source = fs.readFileSync(new URL('../src/main/cindy-brain/runtime/ghostBridgeErrorRuntime.js', import.meta.url), 'utf8');

function pageWith(api) {
  const window = { cindy: api };
  runInContext(source, createContext({ window }));
  return window;
}

test('跨隔离边界传来的纯数据在插件页面主上下文重建为带字段的 Error', async () => {
  const window = pageWith({
    tasks: {
      create: async () => {
        throw {
          name: 'Error',
          message: 'permission mode exceeds plugin policy',
          stack: 'preload stack',
          code: 'PERMISSION_DENIED',
          retryable: false,
          reason: 'PERMISSION_MODE_EXCEEDS_PLUGIN_POLICY',
          requiredPermissionMode: 'bypassPermissions',
        };
      },
    },
  });
  const failure = await window.cindy.tasks.create({}).catch((error) => error);
  assert.equal(failure.constructor.name, 'Error');
  assert.equal(typeof failure.stack, 'string');
  assert.equal(failure.message, 'permission mode exceeds plugin policy');
  assert.equal(failure.code, 'PERMISSION_DENIED');
  assert.equal(failure.retryable, false);
  assert.equal(failure.reason, 'PERMISSION_MODE_EXCEEDS_PLUGIN_POLICY');
  assert.equal(failure.requiredPermissionMode, 'bypassPermissions');
});

test('本来就是 Error 的拒绝原样透传', async () => {
  const window = { cindy: {} };
  const context = createContext({ window });
  const original = runInContext('new Error("boom")', context);
  original.code = 'HOST_NOT_READY';
  window.cindy = { tasks: { create: async () => { throw original; } } };
  runInContext(source, context);
  const failure = await window.cindy.tasks.create({}).catch((error) => error);
  assert.equal(failure, original);
  assert.equal(failure.code, 'HOST_NOT_READY');
});

test('同步方法保持同步返回,同步抛出的错误同样重建', () => {
  const window = pageWith({
    ui: { hasConsumers: () => true },
    fs: { request: () => { throw { name: 'Error', message: 'denied', code: 'PERMISSION_DENIED' }; } },
  });
  assert.equal(window.cindy.ui.hasConsumers('progress'), true);
  assert.throws(
    () => window.cindy.fs.request({}),
    (error) => error.constructor.name === 'Error' && error.code === 'PERMISSION_DENIED',
  );
});

test('桥接无法枚举或无法替换时保留宿主暴露的原始桥接', () => {
  const empty = pageWith({});
  assert.deepEqual(Object.keys(empty.cindy), []);

  const frozen = { cindy: { tasks: { create: async () => 'ok' } } };
  Object.defineProperty(frozen, 'cindy', { value: frozen.cindy, writable: false, configurable: false });
  runInContext(source, createContext({ window: frozen }));
  assert.equal(frozen.cindy.tasks.create instanceof Function, true);
});
