import assert from 'node:assert/strict';
import test from 'node:test';
import { HOOK_AUTHORIZATION_OPEN_CHANNEL } from '../../desktop/src/shared/hookControlIpc.js';
import { createOfficialAuthorizationOpener } from './official-authorization.js';

function opener(state: { current: boolean; desktop: boolean }) {
  const published: Record<string, unknown>[] = [];
  const hints: string[] = [];
  const open = createOfficialAuthorizationOpener({
    isCurrent: () => state.current, hasDesktop: () => state.desktop,
    ownerStamp: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }), publish: event => published.push(event), hint: message => hints.push(message),
  });
  return { open, published, hints };
}

test('the official authorization page opens in the attached desktop window for the current account only', () => {
  const state = { current: true, desktop: true };
  const { open, published, hints } = opener(state);
  open('slack', 'https://relay.invalid/authorize/slack');
  assert.equal(published.length, 1);
  assert.equal(published[0]!.channel, HOOK_AUTHORIZATION_OPEN_CHANNEL);
  assert.deepEqual((published[0]!.payload as { provider: string; url: string }).url, 'https://relay.invalid/authorize/slack');
  state.current = false;
  open('x', 'https://relay.invalid/authorize/x');
  assert.equal(published.length, 1, 'a request from an account that is no longer current is dropped');
  assert.deepEqual(hints, []);
});

test('without an attached desktop window the Host says where to finish connecting instead of opening nothing silently', () => {
  const { open, published, hints } = opener({ current: true, desktop: false });
  open('x', 'https://relay.invalid/authorize/x');
  assert.deepEqual(published, []);
  assert.equal(hints.length, 1);
  assert.match(hints[0]!, /X needs your authorization.*Open Cindy/);
});
