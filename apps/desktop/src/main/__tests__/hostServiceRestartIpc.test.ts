import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  app: { relaunch: vi.fn(), quit: vi.fn() },
  trusted: vi.fn(),
  stop: vi.fn(),
  endpoint: vi.fn(),
  lockFree: vi.fn(),
}));
vi.mock('electron', () => ({ app: mocks.app }));
vi.mock('../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: mocks.trusted }));
vi.mock('../hostAttachConsistencyCore.js', () => ({
  requestControlledHostStop: mocks.stop, readEndpointFileSafe: mocks.endpoint, isProfileLockFreeSync: mocks.lockFree,
}));
vi.mock('../logger.js', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

import {
  createDesktopHostServiceRestart,
  desktopHostServiceRestartFor,
  hostServiceRestartHandler,
} from '../hostServiceRestartIpc.js';

const event = { sender: {} } as never;
const endpoint = { instanceId: 'old-instance', baseUrl: 'http://127.0.0.1:4000', pid: 4321 };
const holdConnectionNotice = () => () => {};
const mayReopen = () => true;
const settled = () => {};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.trusted.mockImplementation(() => {});
});

it('offers nothing for a background service the desktop did not start', () => {
  const attachment = { profile: '/profile', ...endpoint };
  const delegation = { baseUrl: endpoint.baseUrl, instanceId: endpoint.instanceId, token: 't' };
  const base = { hostClientMode: true, unattendedService: false, delegation, attachment, holdConnectionNotice, mayReopen, settled };
  expect(desktopHostServiceRestartFor({ ...base, unattendedService: true })).toBeNull();
  expect(desktopHostServiceRestartFor({ ...base, attachment: undefined })).toBeNull();
  expect(desktopHostServiceRestartFor(base)).not.toBeNull();
});

it('accepts only the two restart modes from a trusted Cindy window', async () => {
  const restart = { run: vi.fn(async () => ({ status: 'busy' as const })), inProgress: () => false };
  const call = (value?: unknown) => hostServiceRestartHandler(restart)(event, value);
  await expect(call('if-idle')).resolves.toEqual({ status: 'busy' });
  await call('drain');
  expect(restart.run.mock.calls).toEqual([['if-idle'], ['drain']]);
  expect(() => call('force')).toThrow(/INVALID_PARAMS/);
  mocks.trusted.mockImplementation(() => { throw new Error('untrusted'); });
  expect(() => call('drain')).toThrow('untrusted');
  expect(restart.run).toHaveBeenCalledTimes(2);
});

it('stops the attached background service as a user stop and reopens Cindy without the old handover result', async () => {
  mocks.stop.mockResolvedValue({ status: 'stopped', alreadyStopped: false, statusCode: 202 });
  mocks.endpoint.mockReturnValue({ state: 'absent' });
  mocks.lockFree.mockReturnValue(true);
  const originalArgv = process.argv;
  process.argv = ['/Applications/Cindy', '--profile-handover-result=done', '--keep'];
  try {
    const service = createDesktopHostServiceRestart({ profile: '/profile', endpoint, holdConnectionNotice, mayReopen, settled });
    await expect(service.run('if-idle')).resolves.toEqual({ status: 'reopening' });
  } finally {
    process.argv = originalArgv;
  }
  expect(mocks.stop).toHaveBeenCalledExactlyOnceWith('/profile', endpoint, { upgrade: false, whenIdle: true, unlessBusy: true });
  expect(mocks.endpoint).toHaveBeenCalledWith('/profile');
  expect(mocks.lockFree).toHaveBeenCalledWith('/profile');
  expect(mocks.app.relaunch).toHaveBeenCalledExactlyOnceWith({ args: ['--keep'] });
  expect(mocks.app.quit).toHaveBeenCalledOnce();
});

it.each([
  ['the endpoint file is still there', { state: 'present', endpoint }, true],
  ['the profile lock is still held', { state: 'absent' }, false],
])('does not reopen Cindy while %s', async (_name, endpointState, lockFree) => {
  mocks.stop.mockResolvedValue({ status: 'stopped', alreadyStopped: false, statusCode: 202 });
  mocks.endpoint.mockReturnValue(endpointState);
  mocks.lockFree.mockReturnValue(lockFree);
  const service = createDesktopHostServiceRestart({ profile: '/profile', endpoint, holdConnectionNotice, mayReopen, settled });
  await expect(service.run('drain')).resolves.toEqual({ status: 'not-stopped' });
  expect(mocks.stop).toHaveBeenCalledExactlyOnceWith('/profile', endpoint, { upgrade: false, whenIdle: false, unlessBusy: false });
  expect(mocks.app.relaunch).not.toHaveBeenCalled();
  expect(mocks.app.quit).not.toHaveBeenCalled();
});
