import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ root: '' }));
vi.mock('../../appSessionState.js', async original => ({
  ...await original<typeof import('../../appSessionState.js')>(),
  activeOwnerScopeKey: () => h.root,
  isAppSessionBoundaryPending: () => false,
  ownerScopedUserDataPath: (...parts: string[]) => [h.root, ...parts].join('/'),
}));

import { apiKeyMemberForConnection, apiKeyPoolMembers, poolDispatchOrder, saveApiKeyPoolMembers } from '../apiKeyMembers.js';
import { accountProviderId, detachMissingProviders, detachRemovedProviders, placeSubscriptionAccount } from '../placement.js';

const PLACEMENT = 'subscription-account-placement.json';
const MEMBERS = 'subscription-api-key-members.json';
const account = (digit: string) => `cindy-${'a'.repeat(12)}-${digit.repeat(8)}-1111-4111-8111-111111111111`;
const OWN = account('1');
const EXTRA = account('2');
const OTHER = account('3');
const SUB = 'openai-sub-11111111';
const OTHER_SUB = 'openai-sub-22222222';
const file = (name: string) => path.join(h.root, name);
const text = (name: string) => readFileSync(file(name), 'utf8');
const current = () => {};
const places = (...ids: string[]) => ids.map(id => accountProviderId('openai', id));

beforeEach(() => {
  h.root = mkdtempSync(path.join(tmpdir(), 'cindy-removed-providers-'));
  writeFileSync(file(PLACEMENT), JSON.stringify({ accounts: {}, strategies: {}, providers: {
    [SUB]: { kind: 'openai', name: 'First', account: OWN },
    [OTHER_SUB]: { kind: 'openai', name: 'Second', account: OTHER },
  } }));
});
afterEach(() => rmSync(h.root, { recursive: true, force: true }));

it('returns merged accounts and keys to their own providers and leaves other groups alone', async () => {
  await placeSubscriptionAccount('openai', [OWN, EXTRA], 'key-a');
  await placeSubscriptionAccount('openai', OTHER, OTHER_SUB);
  await saveApiKeyPoolMembers('key-a', [{ connectionId: 'key-a' }, { connectionId: 'key-b', weight: 7 }], current, ['key-b', 'key-a']);
  await saveApiKeyPoolMembers(OTHER_SUB, [{ connectionId: 'key-c' }, { connectionId: 'key-d' }], current, ['key-d', 'key-c']);
  const others = apiKeyPoolMembers(OTHER_SUB);

  await detachRemovedProviders(id => id === 'key-a', current);

  expect(places(OWN, EXTRA, OTHER)).toEqual([SUB, SUB, OTHER_SUB]);
  expect(apiKeyMemberForConnection('key-a')).toBeUndefined();
  expect(apiKeyMemberForConnection('key-b')).toMatchObject({ providerId: 'key-b', weight: 7 });
  expect(apiKeyPoolMembers(OTHER_SUB)).toEqual(others);
  expect(poolDispatchOrder(OTHER_SUB, others).map(member => member.connectionId)).toEqual(['key-d', 'key-c']);
});

it('puts accounts without a provider of their own back into the built-in one', async () => {
  await placeSubscriptionAccount('openai', ['default', EXTRA], 'key-a');
  await detachRemovedProviders(id => id === 'key-a', current);
  expect(places('default', EXTRA)).toEqual(['openai', 'openai']);
});

it('drops only the removed key from a subscription it was merged into', async () => {
  await placeSubscriptionAccount('openai', OWN, SUB);
  await saveApiKeyPoolMembers(SUB, [{ connectionId: 'key-a' }, { connectionId: 'key-b' }], current);
  await detachRemovedProviders(id => id === 'key-a', current);
  expect(apiKeyPoolMembers(SUB).map(member => member.connectionId)).toEqual(['key-b']);
  expect(places(OWN)).toEqual([SUB]);
});

it('continues after a stop between the two writes', async () => {
  await placeSubscriptionAccount('openai', OWN, 'key-a');
  await saveApiKeyPoolMembers('key-a', [{ connectionId: 'key-b' }], current);
  let checks = 0;
  const stopSecond = () => { if (++checks === 2) throw new Error('stopped'); };
  await expect(detachRemovedProviders(id => id === 'key-a', stopSecond)).rejects.toThrow('stopped');
  expect(apiKeyMemberForConnection('key-b')?.providerId).toBe('key-b');
  expect(places(OWN)).toEqual(['key-a']);
  await detachRemovedProviders(id => id === 'key-a', current);
  expect(places(OWN)).toEqual([SUB]);
});

it('repairs records that already point at missing providers, once', async () => {
  const gone = 'openai-sub-99999999';
  await placeSubscriptionAccount('openai', OWN, 'key-gone');
  await placeSubscriptionAccount('openai', OTHER, 'key-a');
  await saveApiKeyPoolMembers(gone, [{ connectionId: 'key-b' }, { connectionId: 'key-gone' }], current);
  await saveApiKeyPoolMembers(OTHER_SUB, [{ connectionId: 'key-c' }], current);
  const known = new Set(['key-a', 'key-b', 'key-c']);
  await detachMissingProviders(known, current);
  expect(places(OWN, OTHER)).toEqual([SUB, 'key-a']);
  expect(['key-b', 'key-c', 'key-gone'].map(id => apiKeyMemberForConnection(id)?.providerId)).toEqual(['key-b', OTHER_SUB, undefined]);
  const assertCurrent = vi.fn();
  await detachMissingProviders(known, assertCurrent);
  expect(assertCurrent).not.toHaveBeenCalled();
});

it('changes nothing while the created providers cannot be read', async () => {
  await saveApiKeyPoolMembers(SUB, [{ connectionId: 'key-b' }], current);
  const before = text(MEMBERS);
  writeFileSync(file(PLACEMENT), '{broken');
  await detachMissingProviders(new Set(['key-b']), current);
  expect([text(MEMBERS), text(PLACEMENT)]).toEqual([before, '{broken']);
});

it('leaves an account hidden when its own connection is the one removed', async () => {
  writeFileSync(file('subscription-accounts.json'), JSON.stringify({ bindings: {}, pools: { openai: {
    strategy: 'weighted', accounts: [{ id: EXTRA }], legacyCodexAccounts: { 'web-codex': EXTRA },
  } } }));
  await placeSubscriptionAccount('openai', EXTRA, 'web-codex');
  await detachRemovedProviders(id => id === 'web-codex', current);
  expect(places(EXTRA)).toEqual(['web-codex']);
});

it('defers OpenAI placement repair while subscription-accounts.json is unreadable and repairs once readable', async () => {
  await placeSubscriptionAccount('openai', EXTRA, 'key-gone');
  const before = text(PLACEMENT);
  writeFileSync(file('subscription-accounts.json'), '{broken');

  await detachMissingProviders(new Set(['web-codex']), current);
  expect(places(EXTRA)).toEqual(['key-gone']);
  expect(text(PLACEMENT)).toBe(before);

  await detachRemovedProviders(id => id === 'key-gone', current);
  expect(places(EXTRA)).toEqual(['key-gone']);
  expect(text(PLACEMENT)).toBe(before);

  writeFileSync(file('subscription-accounts.json'), JSON.stringify({ bindings: {}, pools: { openai: {
    strategy: 'weighted', accounts: [{ id: EXTRA }], legacyCodexAccounts: { 'web-codex': EXTRA },
  } } }));
  await detachMissingProviders(new Set(['web-codex']), current);
  expect(places(EXTRA)).toEqual(['web-codex']);
});
