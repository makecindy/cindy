import { expect, it, vi } from 'vitest';

vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: async () => JSON.stringify({ version: 1, enabled: false, onlyEncrypted: false }),
  setItem: async () => undefined,
} }));

import { getMobileAgentNetPreferences, waitForMobileAgentNetPreferences } from '@/device-link/agentNetPreferences';

it('treats a switch the person turned off before this version as their choice', async () => {
  await waitForMobileAgentNetPreferences();
  expect(getMobileAgentNetPreferences()).toMatchObject({ ready: true, enabled: false, undecided: false });
});
