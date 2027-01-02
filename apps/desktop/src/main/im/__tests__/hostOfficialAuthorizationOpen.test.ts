import { describe, expect, it } from 'vitest';
import { HOOK_AUTHORIZATION_OPEN_MAX_AGE_MS } from '../../../shared/hookControlIpc.js';
import { openHostOfficialAuthorization } from '../hostOfficialAuthorizationOpen.js';

const NOW = 1_000_000;
const owner = { dataOwnerId: 'owner-1', ownerGeneration: 3 };
const slackUrl = 'https://relay.example/slack/authorize?state=fixture';
const xUrl = 'https://x.com/i/oauth2/authorize?response_type=code&client_id=c&redirect_uri=https%3A%2F%2Frelay.example%2Fx' +
  '&scope=users.read&state=s&code_challenge=h&code_challenge_method=S256';

async function open(payload: unknown, stamp: unknown = owner, activeOwner: typeof owner | null = owner) {
  const opened: string[] = [];
  const accepted = await openHostOfficialAuthorization({
    payload, ownerStamp: stamp, activeOwner, now: () => NOW, openExternal: async url => { opened.push(url); },
  });
  expect(accepted).toBe(opened.length === 1);
  return opened;
}

describe('openHostOfficialAuthorization', () => {
  it('opens a fresh Slack or X authorization page for the account that asked for it', async () => {
    expect(await open({ provider: 'slack', url: slackUrl, issuedAt: NOW })).toEqual([slackUrl]);
    expect(await open({ provider: 'x', url: xUrl, issuedAt: NOW - HOOK_AUTHORIZATION_OPEN_MAX_AGE_MS })).toEqual([xUrl]);
  });

  it('opens nothing for another account, an earlier sign-in, or while no account is active', async () => {
    const payload = { provider: 'slack', url: slackUrl, issuedAt: NOW };
    expect(await open(payload, { ...owner, dataOwnerId: 'owner-2' })).toEqual([]);
    expect(await open(payload, { ...owner, ownerGeneration: 2 })).toEqual([]);
    expect(await open(payload, null)).toEqual([]);
    expect(await open(payload, owner, null)).toEqual([]);
  });

  it('opens nothing for stale requests, unknown channels, or links that are not that channel\'s authorization page', async () => {
    for (const payload of [
      { provider: 'slack', url: slackUrl, issuedAt: NOW - HOOK_AUTHORIZATION_OPEN_MAX_AGE_MS - 1 },
      { provider: 'slack', url: slackUrl },
      { provider: 'telegram', url: slackUrl, issuedAt: NOW },
      { provider: 'constructor', url: slackUrl, issuedAt: NOW },
      { provider: 'slack', url: 'http://relay.example/slack/authorize', issuedAt: NOW },
      { provider: 'slack', url: 'https://user:secret@relay.example/slack', issuedAt: NOW },
      { provider: 'slack', url: 'file:///etc/passwd', issuedAt: NOW },
      { provider: 'slack', url: `https://relay.example/${'a'.repeat(8192)}`, issuedAt: NOW },
      { provider: 'x', url: slackUrl, issuedAt: NOW },
      null,
    ]) expect(await open(payload)).toEqual([]);
  });
});
