import assert from 'node:assert/strict';
import test from 'node:test';
import { DEVICE_LINK_PUSH } from '../../desktop/src/shared/deviceLinkIpc.js';
import { createCloudGuestBinding } from './cloud-guest-binding.ts';
import { createEventHub } from './events.mjs';

function host() {
  const events = createEventHub();
  const connection = { enabled: true, status: 'online', id: 'host' };
  const link = { state: () => connection, getSelfDeviceId: () => connection.id };
  const state = {
    runtime: { state: 'ready', storage: 'ready', owner: 'member' },
    databaseOwner: 'member', sessionOwner: 'member', accountOwner: 'member',
    realm: 'global', deviceId: 'host', link: link as typeof link | null,
    token: 'first', suspended: false,
  };
  const calls: { region: string; access(): string | null; signal: AbortSignal }[] = [];
  const binding = createCloudGuestBinding(() => state.suspended ? null : state, (region, access, signal) => {
    calls.push({ region, access, signal });
  });
  events.subscribe(binding.onEvent);
  const change = (status: string) => {
    connection.status = status;
    events.publish({ type: 'plugin_push', channel: DEVICE_LINK_PUSH.STATUS_CHANGED });
  };
  const refresh = () => events.publish({ type: 'auth_changed' });
  return { binding, calls, state, link, connection, change, refresh };
}

test('a login or temporary client cannot confirm a Host before storage and the resident link are ready', () => {
  const { state, calls, binding, link, refresh, change } = host();
  state.runtime.storage = 'unopened';
  state.runtime.state = 'uninitialized';
  state.link = null;
  refresh();
  state.link = link;
  change('online');
  state.runtime.storage = 'error';
  state.runtime.state = 'error';
  refresh();
  state.runtime.storage = 'ready';
  binding.check();
  state.runtime.state = 'ready';
  state.link = null;
  refresh();
  state.link = link;
  change('connecting');
  assert.equal(calls.length, 0);
  change('online');
  change('online');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].region, 'global');
  assert.equal(calls[0].access(), 'first');
});

test('an already online Host checks again after an outage and a refresh supplies the current session', () => {
  const { state, calls, binding, refresh, change } = host();
  binding.check();
  const first = calls[0].access;
  change('connecting');
  assert.equal(first(), null);
  state.token = 'second';
  refresh();
  assert.equal(calls.length, 1);
  change('online');
  assert.equal(calls.length, 2);
  assert.equal(first(), 'second');
  state.token = 'third';
  refresh();
  assert.equal(calls.at(-1)?.access(), 'third');
  assert.equal(first(), 'third');
  assert.ok(calls.every(call => call.signal === calls[0].signal && !call.signal.aborted));
});

test('online identity changes cancel prior confirmations even when the same device or account returns', () => {
  const { state, calls, binding, connection, change, refresh } = host();
  binding.check();
  const switchOwner = (owner: string) => {
    state.runtime.owner = state.databaseOwner = state.sessionOwner = state.accountOwner = owner;
    change('online');
  };
  switchOwner('other');
  switchOwner('member');
  assert.equal(calls.length, 3);
  assert.equal(calls[0].access(), null);
  assert.equal(calls[1].access(), null);
  assert.equal(calls[2].access(), 'first');
  state.realm = 'cn';
  change('online');
  state.deviceId = connection.id = 'new';
  refresh();
  assert.equal(calls.length, 5);
  assert.ok(calls.slice(0, -1).every(call => call.signal.aborted && call.access() === null));
  assert.equal(calls[4].signal.aborted, false);
  assert.equal(calls[4].region, 'cn');
  assert.equal(calls[4].access(), 'first');
});

test('a new account cancels the old request before the new runtime or link can come online', () => {
  const { state, calls, binding, change, refresh } = host();
  binding.check();
  change('connecting');
  assert.equal(calls[0].signal.aborted, false);
  state.accountOwner = 'other';
  refresh();
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(calls.length, 1);
  state.runtime.owner = state.databaseOwner = state.sessionOwner = 'other';
  change('online');
  assert.equal(calls.length, 2);
  state.suspended = true;
  refresh();
  assert.equal(calls[1].signal.aborted, true);
});

test('disabled control, a mismatched identity or a closed profile cannot supply a confirmation', () => {
  const { state, calls, binding, connection, refresh } = host();
  binding.check();
  const access = calls[0].access;
  const refused = () => {
    assert.equal(access(), null);
    refresh();
    assert.equal(calls.length, 1);
  };
  connection.enabled = false;
  refused();
  connection.enabled = true;
  connection.id = 'another-device';
  refused();
  connection.id = state.deviceId;
  for (const key of ['databaseOwner', 'sessionOwner', 'accountOwner'] as const) {
    state[key] = 'other';
    refused();
    state[key] = state.runtime.owner;
  }
  state.suspended = true;
  refused();
  state.suspended = false;
  state.realm = 'cn';
  assert.equal(access(), null);
  binding.check();
  assert.equal(calls.at(-1)?.region, 'cn');
  state.deviceId = connection.id = 'new';
  assert.equal(calls.at(-1)?.access(), null);
});
