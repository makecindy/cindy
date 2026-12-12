import { expect, it, vi } from 'vitest';
import { handlePluginObserveRequest, type PluginObserveAdapter } from '../pluginObserveSlot.js';

const task = { id: 't', title: 'Task', agentKind: 'cc', archived: false, status: 'idle' as const, lastActivityAt: 1 };
const adapter = (): PluginObserveAdapter => ({
  projectTasks: vi.fn(async () => [task]),
  openTask: vi.fn(async (_id: string, guard: () => void) => guard()),
  openSession: vi.fn(async (_id: string, _deviceId: string | undefined, guard: () => void) => guard()),
});
const denied = () => { throw Object.assign(new Error('PERMISSION_DENIED'), { code: 'PERMISSION_DENIED' }); };

it('returns task metadata and opens a task through the guarded adapter', async () => {
  const a = adapter();
  expect(await handlePluginObserveRequest(a, { kind: 'project-tasks', project: '/repo' }, () => {})).toEqual({ ok: true, data: { tasks: [task] } });
  expect(await handlePluginObserveRequest(a, { kind: 'open-task', taskId: 't' }, () => {})).toEqual({ ok: true, data: { opened: true } });
  expect(a.openTask).toHaveBeenCalledWith('t', expect.any(Function));
  expect(await handlePluginObserveRequest(a, { kind: 'open-task', taskId: 't', newWindow: false }, () => {})).toEqual({ ok: true, data: { opened: true } });
  expect(a.openTask).toHaveBeenLastCalledWith('t', expect.any(Function));
  expect(await handlePluginObserveRequest(a, { kind: 'open-task', taskId: 't', newWindow: true }, () => {})).toEqual({ ok: true, data: { opened: true } });
  expect(a.openTask).toHaveBeenLastCalledWith('t', expect.any(Function), { newWindow: true });
  expect(await handlePluginObserveRequest(a, { kind: 'open-session', sessionId: 's', newWindow: false }, () => {}, () => true)).toEqual({ ok: true, data: { opened: true } });
  expect(a.openSession).toHaveBeenLastCalledWith('s', undefined, expect.any(Function));
  expect(await handlePluginObserveRequest(a, { kind: 'open-session', sessionId: 's', deviceId: 'mac-2', newWindow: true }, () => {}, () => true)).toEqual({ ok: true, data: { opened: true } });
  expect(a.openSession).toHaveBeenLastCalledWith('s', 'mac-2', expect.any(Function), { newWindow: true });
});

it.each([
  [{ kind: 'project-tasks' }],
  [{ kind: 'project-tasks', project: ' ' }],
  [{ kind: 'open-task', taskId: 42 }],
  [{ kind: 'open-task', taskId: 'x'.repeat(4097) }],
  [{ kind: 'open-task', taskId: 't', newWindow: 'true' }],
  [{ kind: 'open-task', taskId: 't', newWindow: 1 }],
  [{ kind: 'open-task', taskId: 't', newWindow: null }],
  [{ kind: 'open-session', sessionId: 's', newWindow: 'true' }],
  [{ kind: 'open-session', sessionId: 's', newWindow: 0 }],
  [{ kind: 'open-session', sessionId: 's', newWindow: null }],
  [{ kind: 'open-session', sessionId: 's', newWindow: {} }],
  [{ kind: 'read-messages', taskId: 't' }],
  [null],
])('rejects %j before touching the adapter', async (payload) => {
  const a = adapter();
  expect(await handlePluginObserveRequest(a, payload, () => {}, () => true)).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } });
  expect(a.projectTasks).not.toHaveBeenCalled();
  expect(a.openTask).not.toHaveBeenCalled();
  expect(a.openSession).not.toHaveBeenCalled();
});

it('drops results when approval changes during the read and maps unknown failures', async () => {
  const a = adapter();
  expect(await handlePluginObserveRequest(a, { kind: 'project-tasks', project: '/repo' }, denied)).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
  expect(await handlePluginObserveRequest(a, { kind: 'open-task', taskId: 't' }, denied)).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
  a.projectTasks = async () => { throw new Error('TARGET_UNAVAILABLE'); };
  expect(await handlePluginObserveRequest(a, { kind: 'project-tasks', project: '/x' }, () => {})).toMatchObject({ ok: false, error: { code: 'TARGET_UNAVAILABLE' } });
  a.projectTasks = async () => { throw new Error('/secret/path leaked in message'); };
  expect(await handlePluginObserveRequest(a, { kind: 'project-tasks', project: '/x' }, () => {})).toMatchObject({ ok: false, error: { code: 'HOST_NOT_READY', message: 'HOST_NOT_READY' } });
  expect(await handlePluginObserveRequest(null, { kind: 'project-tasks', project: '/x' }, () => {})).toMatchObject({ ok: false, error: { code: 'HOST_NOT_READY' } });
});
