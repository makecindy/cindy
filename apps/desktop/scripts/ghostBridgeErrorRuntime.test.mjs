import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { test } from 'vitest';

const source = fs.readFileSync(new URL('../src/main/cindy-brain/runtime/ghostBridgeErrorRuntime.js', import.meta.url), 'utf8');

function pageWith(api) {
  const window = {};
  Object.defineProperty(window, '__cindyBridge__', { value: api, writable: false, configurable: false });
  const context = createContext({ window });
  runInContext(source, context);
  return { window, PageError: runInContext('Error', context) };
}

const bridgeDenial = () => ({
  name: 'Error',
  message: 'permission mode exceeds plugin policy',
  stack: 'preload stack',
  code: 'PERMISSION_DENIED',
  retryable: false,
  reason: 'PERMISSION_MODE_EXCEEDS_PLUGIN_POLICY',
  requiredPermissionMode: 'bypassPermissions',
  __cindyBridgeError: true,
});

test('跨隔离边界传来的纯数据在插件页面主上下文重建为带字段的 Error', async () => {
  const { window, PageError } = pageWith({
    tasks: { create: async () => { throw bridgeDenial(); } },
  });
  const descriptor = Object.getOwnPropertyDescriptor(window, 'cindy');
  assert.equal(descriptor.writable, false);
  assert.equal(descriptor.configurable, false);
  const failure = await window.cindy.tasks.create({}).catch((error) => error);
  assert.equal(failure instanceof PageError, true);
  assert.equal(typeof failure.stack, 'string');
  assert.equal(failure.message, 'permission mode exceeds plugin policy');
  assert.equal(failure.code, 'PERMISSION_DENIED');
  assert.equal(failure.retryable, false);
  assert.equal(failure.reason, 'PERMISSION_MODE_EXCEEDS_PLUGIN_POLICY');
  assert.equal(failure.requiredPermissionMode, 'bypassPermissions');
  assert.equal(Object.prototype.hasOwnProperty.call(failure, '__cindyBridgeError'), false);
});

test('本来就是 Error 的拒绝原样透传', async () => {
  const window = {};
  const context = createContext({ window });
  const original = runInContext('new Error("boom")', context);
  original.code = 'HOST_NOT_READY';
  Object.defineProperty(window, '__cindyBridge__', {
    value: { tasks: { create: async () => { throw original; } } },
    writable: false,
    configurable: false,
  });
  runInContext(source, context);
  const failure = await window.cindy.tasks.create({}).catch((error) => error);
  assert.equal(failure, original);
  assert.equal(failure.code, 'HOST_NOT_READY');
});

test('同步方法保持同步返回,同步抛出的错误同样重建', () => {
  const { window, PageError } = pageWith({
    ui: { hasConsumers: () => true },
    fs: { request: () => { throw { ...bridgeDenial(), message: 'denied', code: 'PERMISSION_DENIED' }; } },
  });
  assert.equal(window.cindy.ui.hasConsumers('progress'), true);
  assert.throws(
    () => window.cindy.fs.request({}),
    (error) => error instanceof PageError && error.code === 'PERMISSION_DENIED',
  );
});

test('插件回调自己抛出的普通对象没有桥接标记,原样透传', () => {
  const own = { reason: 'plugin own object' };
  const { window } = pageWith({ ui: { updateContribution: () => { throw own; } } });
  let thrown;
  try {
    window.cindy.ui.updateContribution();
  } catch (error) {
    thrown = error;
  }
  assert.equal(thrown, own);
});

test('重建时忽略 __proto__ / constructor / prototype 等原型键', async () => {
  const payload = JSON.parse(
    '{"name":"Error","message":"denied","__cindyBridgeError":true,"__proto__":{"polluted":true},"constructor":"x","prototype":"y","code":"PERMISSION_DENIED"}',
  );
  const { window, PageError } = pageWith({
    tasks: { create: async () => { throw payload; } },
  });
  const failure = await window.cindy.tasks.create({}).catch((error) => error);
  assert.equal(failure instanceof PageError, true);
  assert.equal(Object.getPrototypeOf(failure), PageError.prototype);
  assert.equal(failure.constructor, PageError);
  assert.equal(failure.code, 'PERMISSION_DENIED');
  assert.equal(Object.prototype.hasOwnProperty.call(failure, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(failure, 'prototype'), false);
  assert.equal({}.polluted, undefined);
});

test('空桥接也绑定为只读的 window.cindy', () => {
  const { window } = pageWith({});
  assert.deepEqual(Object.keys(window.cindy), []);
  assert.equal(Object.getOwnPropertyDescriptor(window, 'cindy').writable, false);
});

test('window.cindy 已存在且不可配置时保持原样', () => {
  const existing = { tasks: { create: async () => 'ok' } };
  const window = {};
  Object.defineProperty(window, '__cindyBridge__', {
    value: { tasks: { create: async () => 'other' } },
    writable: false,
    configurable: false,
  });
  Object.defineProperty(window, 'cindy', { value: existing, writable: false, configurable: false });
  runInContext(source, createContext({ window }));
  assert.equal(window.cindy, existing);
});

test('只有 window.cindy 时同样包装并改为只读绑定', async () => {
  const window = { cindy: { tasks: { create: async () => { throw bridgeDenial(); } } } };
  const context = createContext({ window });
  runInContext(source, context);
  const PageError = runInContext('Error', context);
  const failure = await window.cindy.tasks.create({}).catch((error) => error);
  assert.equal(failure instanceof PageError, true);
  assert.equal(failure.code, 'PERMISSION_DENIED');
  assert.equal(Object.getOwnPropertyDescriptor(window, 'cindy').writable, false);
});
