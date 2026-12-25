import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { configureHostOwner } from '../agent/claude-auth.mjs';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.ts';
import { useDeviceLinkEndpoint } from '../test-support/device-link-endpoint.ts';
import { createHostPluginAutomationAccounts, type HostPluginAutomationAccountState } from './plugin-automation-account.ts';

const ENDPOINT = 'https://device-link.example.test';

const losses: Record<string, (state: HostPluginAutomationAccountState & { enabled: boolean }) => void> = {
  'plugin disabled': state => { state.enabled = false; },
  'device link identity lost': state => { state.identityReady = false; },
  'device id changed': state => { state.deviceId = 'host-device-rejoined'; },
  'signed out': state => { state.authenticated = false; },
};

for (const [cause, lose] of [['still authorized', () => {}] as const, ...Object.entries(losses)]) {
  test(`an automation host selection is sent only while still authorized when the outbound route resolves: ${cause}`, async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-automation-dispatch-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    configureHostOwner({ userDataDir: dir, ownerId: 'automation-dispatch-owner' });
    useDeviceLinkEndpoint(t, ENDPOINT);
    const state = { realm: null, authenticated: true, closed: false, identityReady: true, deviceId: 'host-device', enabled: true };
    const sent: Array<{ url: string; method?: string; body: unknown; cache?: RequestCache }> = [];
    let entered = 0;
    t.mock.method(hostOutbound, 'outboundFetch', async (url: string, init: RequestInit, beforeDispatch: () => void) => {
      entered += 1;
      await Promise.resolve();
      lose(state);
      beforeDispatch();
      sent.push({ url: String(url), method: init.method, body: JSON.parse(String(init.body)), cache: init.cache });
      return Response.json({ revision: 2, selected: true, isPrimary: true, deviceName: 'Host', deviceId: 'host-device' });
    });
    const request = createHostServerApi({ token: () => 'synthetic-token', refresh: async () => false, invalidate: async () => {}, locale: () => 'en' });
    const accounts = createHostPluginAutomationAccounts({ request, state: () => state });
    assert.ok(accounts);
    const selecting = accounts('local/notes', () => state.enabled).select(1, true);

    if (cause === 'still authorized') {
      assert.equal((await selecting).isPrimary, true);
      assert.deepEqual(sent, [{
        url: ENDPOINT + '/api/device-link/plugin-automation-host', method: 'PUT', cache: 'no-store',
        body: { key: 'local/notes', revision: 1, useThisDevice: true },
      }]);
    } else {
      await assert.rejects(selecting);
      assert.deepEqual(sent, []);
    }
    assert.equal(entered, 1);
  });
}
