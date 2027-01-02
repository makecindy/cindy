import assert from 'node:assert/strict';
import test from 'node:test';

import { createEventHub } from '../events.mjs';
import { createHostServer } from '../server.mjs';
import { createWebAuth } from '../web-auth.mjs';

const SUGGESTED = { manifest: { id: 'consumer', name: 'Consumer' }, enabled: true,
  oauthReauthorizationSuggested: { sourcePluginName: 'Private Source' } };
const UNAFFECTED = { manifest: { id: 'other', name: 'Other' }, enabled: false };
const ROSTER = [SUGGESTED, UNAFFECTED];
const { oauthReauthorizationSuggested: _suggestion, ...VISIBLE } = SUGGESTED;
const WEB_ROSTER = [VISIBLE, UNAFFECTED];

async function fixture(t) {
  const events = createEventHub();
  const webAuth = createWebAuth();
  const ownerStamp = { dataOwnerId: 'fixture-owner', ownerGeneration: 3 };
  const server = createHostServer({
    token: 'fixture-bearer', instanceId: 'fixture-host', events, webAuth,
    ghosts: async () => ROSTER, readSessionOwnerStamp: () => ownerStamp,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const clients = {
    native: { authorization: 'Bearer fixture-bearer', 'x-cindy-host-instance': 'fixture-host',
      'x-cindy-host-owner': ownerStamp.dataOwnerId, 'x-cindy-host-owner-generation': String(ownerStamp.ownerGeneration) },
    web: { cookie: 'cindy_host_web=' + webAuth.exchange(webAuth.pair()) },
  };
  const publish = () => events.publish({ type: 'plugin_push', channel: 'ghosts:changed',
    payload: { ghosts: ROSTER, rosterChanged: true }, ownerStamp });
  async function roster(headers, query, afterConnect = () => {}) {
    const response = await fetch(base + '/events' + query, { headers, signal: AbortSignal.timeout(4000) });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let connected = false;
    try {
      while (!buffer.includes('"channel":"fixture:fence"')) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        buffer += decoder.decode(chunk.value, { stream: true });
        if (!connected && buffer.includes(': connected')) {
          connected = true;
          while (!events.size()) await new Promise(resolve => setImmediate(resolve));
          afterConnect();
        }
      }
    } finally {
      await reader.cancel();
    }
    return buffer.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)))
      .filter(event => event.channel === 'ghosts:changed');
  }
  const fence = () => events.publish({ type: 'plugin_push', channel: 'fixture:fence' });
  return { base, clients, events, publish, fence, roster };
}

for (const [client, expected] of [['native', ROSTER], ['web', WEB_ROSTER]]) {
  test(`the ${client} plugin list ${client === 'web' ? 'omits' : 'keeps'} reconnect suggestions`, { timeout: 5000 }, async t => {
    const h = await fixture(t);
    const response = await fetch(h.base + '/api/ghosts', { method: 'POST',
      headers: { ...h.clients[client], 'content-type': 'application/json', ...(client === 'web' && { origin: h.base }) }, body: '{}' });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), expected);
  });

  test(`live plugin list changes for ${client} ${client === 'web' ? 'omit' : 'keep'} reconnect suggestions`, { timeout: 5000 }, async t => {
    const h = await fixture(t);
    const seen = await h.roster(h.clients[client], '', () => { h.publish(); h.fence(); });
    assert.deepEqual(seen.map(event => event.payload), [{ ghosts: expected, rosterChanged: true }]);
  });

  test(`replayed plugin list changes for ${client} ${client === 'web' ? 'omit' : 'keep'} reconnect suggestions`, { timeout: 5000 }, async t => {
    const h = await fixture(t);
    const published = h.publish();
    h.fence();
    const { runtime } = h.events.replay({ since: null, runtime: null });
    for (const query of ['?since=0', '?protocol=2&since=0&runtime=' + runtime]) {
      const [event, ...rest] = await h.roster(h.clients[client], query);
      assert.deepEqual(rest, []);
      assert.equal(event.seq, published.seq);
      assert.deepEqual(event.payload, { ghosts: expected, rosterChanged: true });
    }
    assert.deepEqual(published.payload.ghosts, ROSTER);
  });
}
