import { describe, expect, it } from 'vitest';

import { sharedModelSessionContext } from '../session/sharedModelSessionContext';

const input = {
  sessionComputerId: 'session-host-id',
  sessionComputerName: '  Notebook  ',
  agentDeviceId: 'share:current',
  providerId: 'preferred',
  catalogs: [
    {
      deviceId: 'share:pending',
      name: 'Shared by Pending',
      shareSource: { providerId: 'preferred', providerLabel: 'Pending provider', offline: false },
    },
    {
      deviceId: 'share:current',
      name: 'Shared by Test User',
      shareSource: { providerId: 'preferred', providerLabel: 'Current provider', offline: false },
    },
  ],
};

describe('shared model session context', () => {
  it('uses the active sharing route and the separate session computer, never the next catalog entry', () => {
    expect(sharedModelSessionContext(input)).toEqual({
      computer: 'Notebook', source: 'Shared by Test User', provider: 'Current provider',
    });
  });

  it.each([
    { agentDeviceId: null }, { agentDeviceId: 'literal-device' }, { agentDeviceId: 'share:missing' },
    { providerId: null }, { providerId: 'other-provider' }, { sessionComputerId: '' },
    { sessionComputerName: null }, { sessionComputerName: ' ' }, { sessionComputerName: 'session-host-id' },
    { sessionComputerName: 'share:ineligible' },
  ])('hides an unverified or unrelated route (%j)', (change) => {
    expect(sharedModelSessionContext({ ...input, ...change })).toBeNull();
  });

  it('omits removed or paused shares but can display a known offline provider label', () => {
    const route = input.catalogs[1]!;
    const resolve = (catalogs: Parameters<typeof sharedModelSessionContext>[0]['catalogs']) =>
      sharedModelSessionContext({ ...input, catalogs });
    expect(resolve([{ deviceId: route.deviceId, name: 'Unavailable' }])).toBeNull();
    expect(resolve([{ ...route, offline: true }])).toBeNull();
    expect(resolve([{
      ...route, name: 'Shared by Test User · Offline for now', offline: true,
      shareSource: { ...route.shareSource, offline: true },
    }])?.source).toBe('Shared by Test User · Offline for now');
  });

  it.each(['share:current', 'session-host-id', ''])('does not render raw ID or missing catalog names (%s)', (name) => {
    expect(sharedModelSessionContext({ ...input, catalogs: [{ ...input.catalogs[1]!, name }] })).toBeNull();
  });
});
