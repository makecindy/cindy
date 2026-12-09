// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest';

import {
  acquireCompanionPortraitHub,
  loadCompanionPortraitSdk,
  portraitPartnerId,
  releaseCompanionPortraitHub,
} from '../animated-avatar/companionPortraitRuntime';

const URL_REFERENCE = /url\(#([^)"']+)\)/g;
const HREF_REFERENCE = /href="#([^"]+)"/g;

const OWNER_KEYS = ['surface:first', 'surface:second', 'surface:lease'];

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
});
