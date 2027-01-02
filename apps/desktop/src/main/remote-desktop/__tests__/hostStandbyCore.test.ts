import { expect, it, vi } from 'vitest';
import { REMOTE_DESKTOP_SERVICE_CHANGED_CHANNEL } from '@cindy/maker-shared/host-ipc-registry';
import { createHostStandbyView } from '../hostStandbyCore.js';

const active = { lease: 'lease', peer: 'phone', displayId: '1', controlling: true, connectedAt: 1 };
const stamp = { dataOwnerId: 'owner', ownerGeneration: 1 };

function setup() {
  let owner: typeof stamp | null = stamp;
  const ports = {
    invoke: vi.fn(async (_action: 'permissions' | 'stop'): Promise<unknown> => ({ capture: true, control: false })),
    owner: () => owner, changed: vi.fn(), permissionsNeeded: vi.fn(), turnOff: vi.fn(async () => {}),
  };
  const view = createHostStandbyView(ports);
  const push = (state: object, from: unknown = stamp) => view.receive(REMOTE_DESKTOP_SERVICE_CHANGED_CHANNEL,
    { attached: true, active: null, permissionsNeeded: false, stopRequested: false, ...state }, from);
  return { ports, view, push, signInAs(value: typeof stamp | null) { owner = value; } };
}

it('shows who controls this computer from what Host reports, and clears it when the connection to Host drops', () => {
  const { view, push, ports } = setup();
  expect(view.service.isConnected).toBe(false);
  expect(view.receive('another:channel', {}, stamp)).toBe(false);
  expect(push({ active })).toBe(true);
  expect(view.service.isDesktopStandby).toBe(true);
  expect(view.service.currentRemoteDesktop).toEqual(active);
  push({ active: null });
  expect(view.service.currentRemoteDesktop).toBeNull();
  push({ active });
  view.disconnected();
  expect(view.service.isConnected).toBe(false);
  expect(view.service.currentRemoteDesktop).toBeNull();
  expect(ports.changed).toHaveBeenCalledTimes(4);
});

it('ignores what Host reported for an account that is no longer signed in here', () => {
  const { view, push, ports, signInAs } = setup();
  push({ active, permissionsNeeded: true, stopRequested: true }, { dataOwnerId: 'another', ownerGeneration: 1 });
  expect(view.service.isConnected).toBe(false);
  expect(ports.permissionsNeeded).not.toHaveBeenCalled();
  expect(ports.turnOff).not.toHaveBeenCalled();
  push({ active });
  signInAs(null);
  expect(view.service.currentRemoteDesktop).toBeNull();
});

it('opens the permission guide and saves a stop from the service menu once, and can try again after a failure', async () => {
  const { push, ports } = setup();
  push({ permissionsNeeded: true });
  expect(ports.permissionsNeeded).toHaveBeenCalledOnce();
  ports.turnOff.mockRejectedValueOnce(new Error('disk'));
  push({ stopRequested: true });
  push({ stopRequested: true });
  expect(ports.turnOff).toHaveBeenCalledOnce();
  await vi.waitFor(() => { push({ stopRequested: true }); expect(ports.turnOff).toHaveBeenCalledTimes(2); });
});

it('asks Host for the permissions and the stop', async () => {
  const { view, ports } = setup();
  await expect(view.service.desktopPermissions()).resolves.toEqual({ capture: true, control: false });
  await view.service.stopRemoteDesktopLease('lease');
  expect(ports.invoke.mock.calls).toEqual([['permissions'], ['stop']]);
  ports.invoke.mockResolvedValueOnce(null);
  await expect(view.service.desktopPermissions()).rejects.toThrow('REMOTE_DAEMON_NOT_CONNECTED');
});
