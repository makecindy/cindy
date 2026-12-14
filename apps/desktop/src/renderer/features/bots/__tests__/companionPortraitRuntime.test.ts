// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';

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

const OWNER_KEYS = [
  'surface:first',
  'surface:second',
  'surface:lease',
  'surface:shared-a',
  'surface:shared-b',
  'surface:hidden',
  'surface:focus',
  'surface:throttle',
  'surface:pointer',
  'cloud:cindy',
  'cloud:cindy#session:chat-a',
  'cloud:cindy#session:chat-b',
];

function installManualRaf() {
  let nextId = 1;
  const callbacks = new Map<number, FrameRequestCallback>();
  const requestSpy = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
    const id = nextId++;
    callbacks.set(id, cb);
    return id;
  });
  const cancelSpy = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation((id: number) => {
    callbacks.delete(id);
  });
  return {
    pendingCount: () => callbacks.size,
    requestCount: () => requestSpy.mock.calls.length,
    cancelCount: () => cancelSpy.mock.calls.length,
    step(now: number) {
      const entries = Array.from(callbacks.entries());
      callbacks.clear();
      for (const [, cb] of entries) cb(now);
    },
  };
}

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
  vi.restoreAllMocks();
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

  it('drives multiple hubs from one shared rAF loop and cancels immediately when empty', async () => {
    const raf = installManualRaf();
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const sdk = await loadCompanionPortraitSdk();
    const partnerId = portraitPartnerId(sdk, 0);
    if (!partnerId) throw new Error('missing partner');

    const firstHub = acquireCompanionPortraitHub(sdk, 'surface:shared-a');
    const secondHub = acquireCompanionPortraitHub(sdk, 'surface:shared-b');
    const firstHost = document.createElement('span');
    const secondHost = document.createElement('span');
    document.body.append(firstHost, secondHost);

    const first = firstHub.mount(firstHost, partnerId, { mode: 'live' });
    const second = secondHub.mount(secondHost, partnerId, { mode: 'live' });
    expect(raf.pendingCount()).toBe(1);
    expect(raf.requestCount()).toBe(1);

    first.unmount();
    expect(raf.pendingCount()).toBe(1);
    second.unmount();
    expect(raf.pendingCount()).toBe(0);
    expect(raf.cancelCount()).toBe(1);
  });

  it('cancels rAF while document.hidden is true and resumes on visibilitychange', async () => {
    const raf = installManualRaf();
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    let hidden = false;
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    const sdk = await loadCompanionPortraitSdk();
    const partnerId = portraitPartnerId(sdk, 0);
    if (!partnerId) throw new Error('missing partner');

    const hub = acquireCompanionPortraitHub(sdk, 'surface:hidden');
    const host = document.createElement('span');
    document.body.append(host);
    const handle = hub.mount(host, partnerId, { mode: 'live' });
    expect(raf.pendingCount()).toBe(1);

    hidden = true;
    document.dispatchEvent(new Event('visibilitychange'));
    expect(raf.pendingCount()).toBe(0);

    hidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
    expect(raf.pendingCount()).toBe(1);

    handle.unmount();
  });

  it('pauses idle hubs when unfocused while keeping active hubs ticking', async () => {
    const raf = installManualRaf();
    let focused = true;
    vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
    const sdk = await loadCompanionPortraitSdk();
    const partnerId = portraitPartnerId(sdk, 0);
    if (!partnerId) throw new Error('missing partner');

    const hub = acquireCompanionPortraitHub(sdk, 'surface:focus');
    const host = document.createElement('span');
    document.body.append(host);
    const handle = hub.mount(host, partnerId, { mode: 'live' });
    expect(raf.pendingCount()).toBe(1);

    focused = false;
    window.dispatchEvent(new Event('blur'));
    expect(raf.pendingCount()).toBe(0);

    hub.setState(partnerId, 'coding', { poke: false });
    expect(raf.pendingCount()).toBe(1);

    hub.setState(partnerId, 'idle', { poke: false });
    expect(raf.pendingCount()).toBe(0);

    focused = true;
    window.dispatchEvent(new Event('focus'));
    expect(raf.pendingCount()).toBe(1);

    handle.unmount();
  });

  it('throttles SVG frame updates and skips redundant DOM attribute writes', async () => {
    const raf = installManualRaf();
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const sdk = await loadCompanionPortraitSdk();
    const partnerId = portraitPartnerId(sdk, 0);
    if (!partnerId) throw new Error('missing partner');

    const hub = acquireCompanionPortraitHub(sdk, 'surface:throttle');
    const host = document.createElement('span');
    document.body.append(host);
    const handle = hub.mount(host, partnerId, { mode: 'live' });

    const root = host.querySelector('.c3-root') as Element;
    const eyesHappy = host.querySelector('.c3-eyes-happy') as Element;
    const fx = host.querySelector('.fx-layer') as Element;
    const rootSetAttr = vi.spyOn(root, 'setAttribute');
    const happySetAttr = vi.spyOn(eyesHappy, 'setAttribute');
    const fxInnerHtml = vi.spyOn(fx, 'innerHTML', 'set');

    raf.step(100);
    raf.step(116);
    raf.step(132);
    raf.step(166);
    expect(rootSetAttr).not.toHaveBeenCalled();

    raf.step(200);
    expect(rootSetAttr).toHaveBeenCalledTimes(1);
    expect(happySetAttr).not.toHaveBeenCalled();
    expect(fxInnerHtml).not.toHaveBeenCalled();

    hub.setState(partnerId, 'coding', { poke: false });
    raf.step(216);
    expect(rootSetAttr).toHaveBeenCalledTimes(2);
    raf.step(232);
    expect(rootSetAttr).toHaveBeenCalledTimes(2);
    raf.step(266);
    expect(rootSetAttr).toHaveBeenCalledTimes(3);
    expect(happySetAttr).not.toHaveBeenCalled();
    expect(fxInnerHtml).not.toHaveBeenCalled();

    handle.unmount();
  });

  it('attaches no pointermove listener when parallax is disabled and toggles on setParallax', async () => {
    const addSpy = vi.spyOn(window, 'addEventListener');
    const removeSpy = vi.spyOn(window, 'removeEventListener');
    const sdk = await loadCompanionPortraitSdk();

    const hub = acquireCompanionPortraitHub(sdk, 'surface:pointer');
    expect(addSpy.mock.calls.filter(([event]) => event === 'pointermove')).toHaveLength(0);

    hub.setParallax(true);
    expect(addSpy.mock.calls.filter(([event]) => event === 'pointermove')).toHaveLength(1);

    hub.setParallax(false);
    expect(removeSpy.mock.calls.filter(([event]) => event === 'pointermove')).toHaveLength(1);
  });
});
