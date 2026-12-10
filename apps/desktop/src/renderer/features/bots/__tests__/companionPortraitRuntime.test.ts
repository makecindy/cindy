// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest';

import {
  acquireCompanionPortraitHub,
  companionPortraitHubKey,
  loadCompanionPortraitSdk,
  portraitPartnerId,
  releaseCompanionPortraitHub,
  sameCompanionActivity,
} from '../animated-avatar/companionPortraitRuntime';

const URL_REFERENCE = /url\(#([^)"']+)\)/g;
const HREF_REFERENCE = /href="#([^"]+)"/g;

const OWNER_KEYS = ['surface:first', 'surface:second', 'surface:lease', 'cloud:cindy', 'cloud:cindy#session:chat-a', 'cloud:cindy#session:chat-b'];

function idsIn(node: Element): string[] {
  return Array.from(node.querySelectorAll('[id]'), (element) => element.id);
}

function referencesIn(node: Element): string[] {
  return [
    ...Array.from(node.outerHTML.matchAll(URL_REFERENCE), (match) => match[1]),
    ...Array.from(node.outerHTML.matchAll(HREF_REFERENCE), (match) => match[1]),
  ].filter((reference): reference is string => !!reference);
}

afterEach(() => {
  for (const ownerKey of OWNER_KEYS) releaseCompanionPortraitHub(ownerKey);
  document.body.replaceChildren();
});

describe('companion portrait hub leases', () => {
  it('gives two hubs mounting the same partner document-unique fragment ids', async () => {
    const sdk = await loadCompanionPortraitSdk();
    const partnerId = portraitPartnerId(sdk, 0);
    if (!partnerId) throw new Error('missing partner');
    const firstHub = acquireCompanionPortraitHub(sdk, 'surface:first');
    const secondHub = acquireCompanionPortraitHub(sdk, 'surface:second');
    expect(firstHub).not.toBe(secondHub);

    const firstHost = document.createElement('span');
    const secondHost = document.createElement('span');
    document.body.append(firstHost, secondHost);
    const first = firstHub.mount(firstHost, partnerId, { mode: 'live' });
    const second = secondHub.mount(secondHost, partnerId, { mode: 'live' });

    const ids = idsIn(document.body);
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);

    const firstIds = new Set(idsIn(firstHost));
    const secondIds = new Set(idsIn(secondHost));
    expect(firstIds.size).toBeGreaterThan(0);
    expect([...firstIds].filter((id) => secondIds.has(id))).toEqual([]);

    for (const host of [firstHost, secondHost]) {
      const references = referencesIn(host);
      expect(references.length).toBeGreaterThan(0);
      for (const reference of references) {
        expect(host.querySelector(`[id="${reference}"]`)).not.toBeNull();
      }
    }

    first.unmount();
    second.unmount();
  });

  it('destroys a shared hub only when the last holder releases its lease', async () => {
    const sdk = await loadCompanionPortraitSdk();
    const first = acquireCompanionPortraitHub(sdk, 'surface:lease');
    expect(acquireCompanionPortraitHub(sdk, 'surface:lease')).toBe(first);
    releaseCompanionPortraitHub('surface:lease');
    expect(acquireCompanionPortraitHub(sdk, 'surface:lease')).toBe(first);
    releaseCompanionPortraitHub('surface:lease');
    releaseCompanionPortraitHub('surface:lease');
    expect(acquireCompanionPortraitHub(sdk, 'surface:lease')).not.toBe(first);
  });

  it('never lets a live session bubble alias the partner-level hub', () => {
    const partner = companionPortraitHubKey('cloud:cindy');
    const firstSession = companionPortraitHubKey('cloud:cindy', 'chat-a');
    const secondSession = companionPortraitHubKey('cloud:cindy', 'chat-b');
    expect(partner).toBe('cloud:cindy');
    expect(firstSession).not.toBe(partner);
    expect(secondSession).not.toBe(partner);
    expect(firstSession).not.toBe(secondSession);
  });

  it('treats two activities as one avatar source only when every state-machine field matches', () => {
    const summary = (currentActionSummary: string) => ({ phase: 'running', currentActionSummary });
    expect(sameCompanionActivity(null, null)).toBe(true);
    expect(sameCompanionActivity(null, { phase: 'running' })).toBe(false);
    expect(sameCompanionActivity({ phase: 'running' }, { phase: 'running' })).toBe(true);
    expect(sameCompanionActivity(summary('a'), summary('b'))).toBe(true);
    expect(sameCompanionActivity({ phase: 'running', workingPhase: 'thinking' }, { phase: 'running', workingPhase: 'reading-file' })).toBe(false);
    expect(sameCompanionActivity({ phase: 'completed', lastActivityAtMs: 5 }, { phase: 'completed', lastActivityAtMs: 6 })).toBe(false);
    expect(sameCompanionActivity({ phase: 'running', gracefulStopState: 'none' }, { phase: 'running', gracefulStopState: 'requested' })).toBe(false);
  });

  it('gives a session bubble hub its own document-unique fragments next to the partner hub', async () => {
    const sdk = await loadCompanionPortraitSdk();
    const partnerKey = 'cloud:cindy';
    const sessionKey = companionPortraitHubKey(partnerKey, 'chat-a');
    const partnerId = portraitPartnerId(sdk, 0);
    if (!partnerId) throw new Error('missing partner');
    const partnerHub = acquireCompanionPortraitHub(sdk, partnerKey);
    const sessionHub = acquireCompanionPortraitHub(sdk, sessionKey);
    expect(partnerHub).not.toBe(sessionHub);

    const partnerHost = document.createElement('span');
    const sessionHost = document.createElement('span');
    document.body.append(partnerHost, sessionHost);
    const partnerSlot = partnerHub.mount(partnerHost, partnerId, { mode: 'live' });
    const sessionSlot = sessionHub.mount(sessionHost, partnerId, { mode: 'live' });
    partnerHub.setState(partnerId, 'coding');
    sessionHub.setState(partnerId, 'done');
    expect(partnerHub.getState(partnerId)).toBe('coding');
    expect(sessionHub.getState(partnerId)).toBe('done');

    const ids = idsIn(document.body);
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);

    sessionSlot.unmount();
    expect(partnerHub.getState(partnerId)).toBe('coding');
    partnerSlot.unmount();
  });
});
