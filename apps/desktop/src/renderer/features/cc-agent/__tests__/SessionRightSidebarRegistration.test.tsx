// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { SessionRightSidebarRegistration } from '../SessionRightSidebarRegistration';

afterEach(cleanup);

it('registers standalone history navigation and clears it when route ownership changes', () => {
  const setAvailable = vi.fn();
  const setSessionId = vi.fn();
  const setWorkdir = vi.fn();
  const props = {
    ownsRoute: true, readOnly: false, sessionId: 'archived-worker', workdir: '/repo/worker',
    remoteHostId: null, deviceLinkDeviceId: 'remote-device', subagentsAvailable: true,
    initialCollapsed: false, writeInitialCollapsedRecord: true,
    setAvailable, setSessionId, setWorkdir,
  };
  const view = render(<SessionRightSidebarRegistration {...props} />);
  expect(setAvailable).toHaveBeenLastCalledWith(true);
  expect(setSessionId).toHaveBeenLastCalledWith('archived-worker', {
    subagentsAvailable: true, initialCollapsed: false, writeInitialCollapsedRecord: true,
  });
  expect(setWorkdir).toHaveBeenLastCalledWith('/repo/worker', null, 'remote-device');
  view.rerender(<SessionRightSidebarRegistration {...props} ownsRoute={false} />);
  expect(setAvailable).toHaveBeenLastCalledWith(false);
  expect(setSessionId).toHaveBeenLastCalledWith(null);
  expect(setWorkdir).toHaveBeenLastCalledWith('', null, undefined);
  view.rerender(<SessionRightSidebarRegistration {...props} readOnly />);
  expect(setSessionId).toHaveBeenCalledTimes(2);
  view.rerender(<SessionRightSidebarRegistration {...props} />);
  expect(setSessionId).toHaveBeenLastCalledWith('archived-worker', expect.any(Object));
  view.unmount();
  expect(setSessionId).toHaveBeenLastCalledWith(null);
});
