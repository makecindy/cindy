// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { toDeviceListItems } from '@/device-link/devices';
import { useHomeDeviceModels } from '@/session/homeDeviceModels';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it('keeps the home list input when a device directory refresh brings the same computers', () => {
  const root = createRoot(document.createElement('div'));
  const seen = new Set<unknown>();
  const directory = (seenAt: number, name = 'Studio') => toDeviceListItems([
    { deviceId: 'mac-1', name, platform: 'darwin', online: true, busy: false, isSelf: false, remoteControlEnabled: true, lastSeenAt: new Date(seenAt).toISOString() },
    { deviceId: 'mac-2', name: 'Laptop', platform: 'darwin', online: true, busy: false, isSelf: false, remoteControlEnabled: true, lastSeenAt: new Date(seenAt).toISOString() },
  ], seenAt);
  function Probe({ rows }: { rows: ReturnType<typeof directory> }) {
    seen.add(useHomeDeviceModels(rows));
    return null;
  }
  const render = (rows: ReturnType<typeof directory>) => act(() => root.render(createElement(Probe, { rows })));
  for (let index = 0; index < 6; index += 1) render(directory(1_700_000_000_000 + index * 1_000));
  expect(seen.size).toBe(1);
  render(directory(1_700_000_006_000, 'Renamed'));
  expect(seen.size).toBe(2);
  expect([...seen].at(-1)).toContainEqual(expect.objectContaining({ deviceId: 'mac-1', name: 'Renamed' }));
  act(() => root.unmount());
});
