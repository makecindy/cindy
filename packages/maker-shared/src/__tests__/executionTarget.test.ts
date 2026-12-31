import { expect, it } from 'vitest';
import { executionCapabilities, switchesSessionHost } from '../executionTarget.js';

it('keeps workspace access separate from session ownership and negotiated engine support', () => {
  expect(switchesSessionHost({ kind: 'host', deviceId: 'd' })).toBe(true);
  expect(switchesSessionHost({ kind: 'device-share', shareId: 's', hostDeviceId: 'd' })).toBe(false);
  expect(executionCapabilities(undefined)).toEqual({});
  expect(executionCapabilities({ shellTimeout: true, projectContext: true, hostToolsOnly: 1, other: true }))
    .toEqual({ shellTimeout: true, projectContext: true });
});
