import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { beforeEach, expect, it, vi } from 'vitest';

type GhostPageApi = {
  tasks: { create(req: Record<string, unknown>): Promise<unknown> };
  targets: { send(req: Record<string, unknown>): Promise<unknown> };
};

const boundary = vi.hoisted(() => ({
  name: '',
  api: null as GhostPageApi | null,
  invoke: vi.fn(),
}));

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (name: string, api: GhostPageApi) => { boundary.name = name; boundary.api = api; } },
  ipcRenderer: { invoke: boundary.invoke, on: () => undefined },
}));

import '../ghostPreload';

const runtimeSource = readFileSync(new URL('../../main/cindy-brain/runtime/ghostBridgeErrorRuntime.js', import.meta.url), 'utf8');

const copyThroughContextIsolation = (value: unknown): unknown => {
  if (value instanceof Error) return { name: value.name, message: value.message, stack: value.stack };
  if (Array.isArray(value)) return value.map(copyThroughContextIsolation);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copyThroughContextIsolation(item)]));
  }
  return value;
};

beforeEach(() => {
  boundary.invoke.mockReset();
  boundary.invoke.mockResolvedValue({
    ok: false,
    error: {
      code: 'PERMISSION_DENIED',
      message: 'permission mode exceeds plugin policy',
      retryable: false,
      reason: 'PERMISSION_MODE_EXCEEDS_PLUGIN_POLICY',
      requiredPermissionMode: 'bypassPermissions',
    },
  });
});

it('桌面内嵌插件页面读到任务拒绝的机器可读字段', async () => {
  const failure = await boundary.api!.tasks.create({}).catch((error: unknown) => error);
  const crossed = copyThroughContextIsolation(failure) as Record<string, unknown>;
  expect(crossed).toMatchObject({
    message: 'permission mode exceeds plugin policy',
    code: 'PERMISSION_DENIED',
    reason: 'PERMISSION_MODE_EXCEEDS_PLUGIN_POLICY',
    requiredPermissionMode: 'bypassPermissions',
  });
});

it('桌面内嵌插件页面读到项目目标拒绝的机器可读字段', async () => {
  const failure = await boundary.api!.targets.send({}).catch((error: unknown) => error);
  const crossed = copyThroughContextIsolation(failure) as Record<string, unknown>;
  expect(crossed).toMatchObject({
    code: 'PERMISSION_DENIED',
    reason: 'PERMISSION_MODE_EXCEEDS_PLUGIN_POLICY',
    requiredPermissionMode: 'bypassPermissions',
  });
});

it('preload 暴露 __cindyBridge__，插件页面包装后 window.cindy 只读且拒绝是带字段的 Error', async () => {
  expect(boundary.name).toBe('__cindyBridge__');
  const window: Record<string, unknown> = {};
  Object.defineProperty(window, '__cindyBridge__', { value: boundary.api, writable: false, configurable: false });
  const context = createContext({ window });
  runInContext(runtimeSource, context);
  const descriptor = Object.getOwnPropertyDescriptor(window, 'cindy')!;
  expect(descriptor.writable).toBe(false);
  expect(descriptor.configurable).toBe(false);
  const PageError = runInContext('Error', context);
  const failure = await (window.cindy as GhostPageApi).tasks.create({}).catch((error: unknown) => error);
  expect(failure instanceof PageError).toBe(true);
  expect(failure).toMatchObject({
    message: 'permission mode exceeds plugin policy',
    code: 'PERMISSION_DENIED',
    retryable: false,
    reason: 'PERMISSION_MODE_EXCEEDS_PLUGIN_POLICY',
    requiredPermissionMode: 'bypassPermissions',
  });
});
