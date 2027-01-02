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
});

it('forwards optional messageId for open-session and keeps omitted calls unchanged', async () => {
  const a = adapter();
  expect(await handlePluginObserveRequest(a, { kind: 'open-session', sessionId: 's1' }, () => {}, () => true)).toEqual({ ok: true, data: { opened: true } });
  expect(a.openSession).toHaveBeenLastCalledWith('s1', undefined, expect.any(Function));
  expect(await handlePluginObserveRequest(a, { kind: 'open-session', sessionId: 's1', deviceId: 'studio', messageId: 'msg-1' }, () => {}, () => true)).toEqual({ ok: true, data: { opened: true } });
  expect(a.openSession).toHaveBeenLastCalledWith('s1', 'studio', expect.any(Function), 'msg-1');
});

it.each([
  [{ kind: 'project-tasks' }],
  [{ kind: 'project-tasks', project: ' ' }],
  [{ kind: 'open-task', taskId: 42 }],
  [{ kind: 'open-task', taskId: 'x'.repeat(4097) }],
  [{ kind: 'open-session', sessionId: 's1', messageId: '' }],
  [{ kind: 'open-session', sessionId: 's1', messageId: '   ' }],
  [{ kind: 'open-session', sessionId: 's1', messageId: null }],
  [{ kind: 'open-session', sessionId: 's1', messageId: 42 }],
  [{ kind: 'open-session', sessionId: 's1', messageId: 'x'.repeat(4097) }],
  [{ kind: 'open-session', sessionId: 's1', messageId: 'msg\n1' }],
  [{ kind: 'open-session', sessionId: 's1', messageId: 'msg\u00001' }],
  [{ kind: 'open-session', sessionId: 's1', messageId: 'msg\u007f1' }],
  [{ kind: 'read-messages', taskId: 't' }],
  [null],
])('rejects %j before touching the adapter', async (payload) => {
  const a = adapter();
  const guard = vi.fn();
  expect(await handlePluginObserveRequest(a, payload, guard, () => true)).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } });
  expect(guard).not.toHaveBeenCalled();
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
