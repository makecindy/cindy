import { beforeEach, expect, it, vi } from 'vitest';

type GhostPageApi = {
  tasks: { create(req: Record<string, unknown>): Promise<unknown> };
  targets: { send(req: Record<string, unknown>): Promise<unknown> };
};

const boundary = vi.hoisted(() => ({
  api: null as GhostPageApi | null,
  invoke: vi.fn(),
}));

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (_name: string, api: GhostPageApi) => { boundary.api = api; } },
  ipcRenderer: { invoke: boundary.invoke, on: () => undefined },
}));

import '../ghostPreload';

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
