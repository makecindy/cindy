// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { runAppAction } from '..';

const task = { id: 'task', title: 'Release notes', status: 'active', source: 'desktop', agentKind: 'codex' };
const office = { deviceId: 'office', name: '办公室 Mac', platform: 'darwin', app: 'cindy-desktop', online: false, remoteControlEnabled: true, controlEnabled: true };
const taskMigration = vi.fn();
const wakeDevice = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  setDataOwnerGeneration('dash');
  taskMigration.mockImplementation(async (deviceId: string | null, { action }: { action: string }) => {
    if (action === 'caps') return { deviceId: deviceId ?? 'here', taskMove: true, agents: ['codex'], anyModel: true, projects: [] };
    if (action === 'move-info') return { moveInfo: { running: false, bindings: [] } };
    return action === 'status' ? { state: 'moving', targetDeviceId: 'office' } : {};
  });
  Object.assign(window, { electronAPI: {
    localDb: { sessions: { get: vi.fn(async () => task) } },
    deviceLink: {
      taskMigration, wakeDevice, onPresenceChanged: () => () => undefined,
      listDevices: async () => ({ devices: [office] }), getStatus: async () => ({}),
      getWolStatus: async () => ({ offlineTargets: { office: { deviceId: 'office', canWake: true } } }),
    },
  } });
});

const move = () => runAppAction({ id: 'task.move', args: { taskId: 'task', targetDeviceId: 'office' } });
const started = () => taskMigration.mock.calls.filter(([, request]) => request.action === 'start');

it('wakes a sleeping computer before moving a task there, and moves nothing when it stays asleep', async () => {
  wakeDevice.mockResolvedValue({ ok: false, errorCode: 'WOL_RATE_LIMITED' });
  await expect(move()).resolves.toMatchObject({ ok: false, code: 'WAKE_FAILED' });
  expect(started()).toEqual([]);
  wakeDevice.mockResolvedValue({ ok: true, alreadyOnline: true });
  await move();
  expect(started()).toEqual([[null, expect.objectContaining({ sessionId: 'task', targetDeviceId: 'office', targetProject: null })]]);
});
