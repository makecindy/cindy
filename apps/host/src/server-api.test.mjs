import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { hostOutbound } from './outbound.mjs';
import { createHostServerApi } from './server-api.ts';
import { configureUserDataDir } from '../../desktop/src/main/userDataPath.ts';
import { beginAppSessionBoundary } from '../../desktop/src/main/appSessionState.ts';
import { ServerApiError } from '../../desktop/src/main/serverApiClient.ts';

test('a 401 from the server reaches the Host renewal as server evidence', async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-server-api-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureUserDataDir(profile);
  t.mock.method(hostOutbound, 'outboundFetch', async () =>
    new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'expired' } }), { status: 401 }));
  const renewals = [];
  const request = createHostServerApi({
    token: () => 'synthetic-access', locale: () => 'en', invalidate: async () => {},
    refresh: async (options) => { renewals.push(options); return false; },
  });
  await assert.rejects(request('/api/fixture', { baseUrl: 'https://example.invalid' }));
  assert.deepEqual(renewals, [{ serverRejectedToken: true }]);
});

test('an account boundary before dispatch keeps the network error contract for ordinary Host requests', async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-server-api-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureUserDataDir(profile);
  let sent = false;
  t.mock.method(hostOutbound, 'outboundFetch', async (_url, _request, beforeDispatch) => {
    const release = beginAppSessionBoundary();
    try {
      beforeDispatch();
      sent = true;
      return Response.json({});
    } finally {
      release();
    }
  });
  const request = createHostServerApi({
    token: () => 'synthetic-access', locale: () => 'en', invalidate: async () => {}, refresh: async () => false,
  });
  await assert.rejects(request('/api/fixture', { baseUrl: 'http://127.0.0.1' }),
    error => error instanceof ServerApiError && error.statusCode === 0 && error.code === 'NETWORK_ERROR');
  assert.equal(sent, false);
});
