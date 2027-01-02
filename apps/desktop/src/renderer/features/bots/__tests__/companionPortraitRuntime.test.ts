// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';

import { companionFrames } from '../animated-avatar/companionFrame';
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
  'surface:lux',
  'surface:pointer',
  'cloud:cindy',
  'cloud:cindy#session:chat-a',
  'cloud:cindy#session:chat-b',
];

function installManualRaf() {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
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
      vi.advanceTimersByTime(Math.ceil(now) - performance.now());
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
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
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

  it('animates Lux stars across idle, thinking and done', async () => {
    const raf = installManualRaf();
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const sdk = await loadCompanionPortraitSdk();
    const partnerId = portraitPartnerId(sdk, 16);
    if (partnerId !== 'lux') throw new Error('missing Lux portrait');

    const hub = acquireCompanionPortraitHub(sdk, 'surface:lux');
    const host = document.createElement('span');
    document.body.append(host);
    const handle = hub.mount(host, partnerId, { mode: 'live' });
    const background = host.querySelectorAll('[class^="lux-bgs-"]');
    const foreground = host.querySelectorAll('[class^="lux-fgs-"]');
    expect(background).toHaveLength(5);
    expect(foreground).toHaveLength(5);
    const backgroundTransforms = () => Array.from(background, (star) => star.getAttribute('transform'));

    const initialIdle = backgroundTransforms();
    raf.step(100);
    raf.step(200);
    expect(backgroundTransforms().map((transform, index) => transform !== initialIdle[index])).toEqual(Array(5).fill(true));

    hub.setState(partnerId, 'thinking', { poke: false });
    const foregroundOpacities = Array.from(foreground, () => new Set<string | null>());
    for (let time = 250; time <= 3500; time += 50) {
      raf.step(time);
      foreground.forEach((star, index) => foregroundOpacities[index].add(star.getAttribute('opacity')));
    }
    for (const opacities of foregroundOpacities) expect(opacities).toEqual(new Set(['0', '1']));

    hub.setState(partnerId, 'done', { poke: false });
    raf.step(3550);
    const initialDone = backgroundTransforms();
    raf.step(3650);
    expect(backgroundTransforms().map((transform, index) => transform !== initialDone[index])).toEqual(Array(5).fill(true));
    expect(Array.from(foreground, (star) => star.getAttribute('opacity'))).toEqual(Array(5).fill('0'));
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

function mockDisplay() {
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++id, callback);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (handle: number) => frames.delete(handle));
  return {
    frames,
    advanceTo(now: number) {
      vi.advanceTimersByTime(Math.ceil(now) - performance.now());
      const callbacks = [...frames.values()];
      frames.clear();
      for (const callback of callbacks) callback(now);
      return callbacks.length;
    },
  };
}

it('runs due portrait ticks without starting a fresh display sequence after each sleep', () => {
  const display = mockDisplay();
  const ticks: number[] = [];
  function tick(now: number) {
    ticks.push(now);
    if (ticks.length < 4) companionFrames.requestAt(tick, now + 50);
  }
  companionFrames.requestAt(tick, 0);
  expect(display.advanceTo(0)).toBe(1);
  const wakes = [50, 100, 150].map((now) => display.advanceTo(now));
  expect(ticks).toEqual([0, 50, 100, 150]);
  expect(wakes).toEqual([0, 0, 0]);
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps WebGL on the display frame when a portrait shares its deadline', () => {
  const display = mockDisplay();
  const paint = vi.fn();
  const portrait = vi.fn();
  companionFrames.request(paint, 0, true);
  companionFrames.requestAt(portrait, 50);
  vi.advanceTimersByTime(50);
  expect(portrait).toHaveBeenCalledExactlyOnceWith(50);
  expect(paint).not.toHaveBeenCalled();
  expect(display.advanceTo(60)).toBe(1);
  expect(paint).toHaveBeenCalledExactlyOnceWith(60);
  expect(portrait).toHaveBeenCalledTimes(1);
});

it('waits for a display frame when the document is hidden at the deadline', () => {
  const display = mockDisplay();
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  const draw = vi.fn();
  companionFrames.requestAt(draw, 50);
  vi.advanceTimersByTime(50);
  expect(draw).not.toHaveBeenCalled();
  hidden.mockReturnValue(false);
  expect(display.advanceTo(60)).toBe(1);
  expect(draw).toHaveBeenCalledExactlyOnceWith(60);
});

it('keeps later deadlines asleep and defers reentrant immediate work to a display frame', () => {
  const display = mockDisplay();
  const calls: string[] = [];
  const later = companionFrames.requestAt(() => calls.push('later'), 100);
  companionFrames.requestAt(() => {
    calls.push('due');
    companionFrames.request(() => calls.push('next'));
  }, 50);
  vi.advanceTimersByTime(49);
  expect(calls).toEqual([]);
  vi.advanceTimersByTime(1);
  const atDeadline = [...calls];
  const wakes = display.advanceTo(55);
  display.advanceTo(60);
  companionFrames.cancel(later);
  expect(calls).toEqual(['due', 'next']);
  expect(wakes).toBe(1);
  expect(atDeadline).toEqual(['due']);
  expect(vi.getTimerCount()).toBe(0);
  expect(display.advanceTo(100)).toBe(0);
});

it.each([60, 90, 120, 144])('keeps portrait speed and drawing cost stable at %i Hz', async (hz) => {
  const sdk = await loadCompanionPortraitSdk();
  const display = mockDisplay();
  const draw = vi.spyOn(sdk.PARTNER_MAP.cindy, 'updatePuppet');
  const hub = acquireCompanionPortraitHub(sdk, 'surface:first');
  const host = document.body.appendChild(document.createElement('span'));
  const avatar = hub.mount(host, 'cindy');
  expect(draw).toHaveBeenCalledTimes(1);

  let frame = 0;
  for (const [state, expectedDraws] of [['idle', 10], ['coding', 20]] as const) {
    avatar.setState(state);
    expect(display.advanceTo(frame * 1000 / hz)).toBe(1);
    draw.mockClear();
    let callbacks = 0;
    for (let i = 0; i < hz; i++) callbacks += display.advanceTo(++frame * 1000 / hz);
    expect(draw).toHaveBeenCalledTimes(expectedDraws);
    expect(draw.mock.calls.reduce((elapsed, [, , dt]) => elapsed + dt, 0)).toBeCloseTo(1);
    if (hz >= 120) expect(callbacks).toBeLessThan(hz / 2);
  }
});

it('shares one display callback across owners and cancels the last pending wakeup', async () => {
  const sdk = await loadCompanionPortraitSdk();
  const display = mockDisplay();
  const avatars = ['surface:first', 'surface:second'].map(key => {
    const host = document.body.appendChild(document.createElement('span'));
    return acquireCompanionPortraitHub(sdk, key).mount(host, 'cindy');
  });
  expect(display.advanceTo(0)).toBe(1);
  expect(vi.getTimerCount()).toBe(1);
  expect(display.advanceTo(16)).toBe(0);
  expect(display.advanceTo(50)).toBe(0);
  avatars[0].setState('coding');
  const draw = vi.spyOn(sdk.PARTNER_MAP.cindy, 'updatePuppet');
  expect(display.advanceTo(67)).toBe(1);
  expect(draw).toHaveBeenCalledTimes(1);
  expect(draw.mock.calls[0][0].state).toBe('coding');
  expect(display.advanceTo(100)).toBe(1);
  expect(draw).toHaveBeenCalledTimes(2);
  expect(draw.mock.calls[1][0].state).toBe('idle');
  expect(display.advanceTo(117)).toBe(1);
  expect(draw).toHaveBeenCalledTimes(3);
  avatars.forEach(avatar => avatar.unmount());
  expect(display.frames.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it('reuses the same effect nodes until the animation changes shape', async () => {
  const sdk = await loadCompanionPortraitSdk();
  const display = mockDisplay();
  const host = document.body.appendChild(document.createElement('span'));
  const hub = acquireCompanionPortraitHub(sdk, 'surface:first');
  const avatar = hub.mount(host, 'cat');
  const fx = sdk.PARTNER_MAP.cat.bindRig(host).fx!;
  avatar.setState('thinking');
  display.advanceTo(16);
  const circle = fx.querySelector('circle')!;
  const y = circle.getAttribute('cy');
  display.advanceTo(67);
  expect(fx.querySelector('circle')).toBe(circle);
  expect(circle.getAttribute('cy')).not.toBe(y);
  avatar.setState('done');
  display.advanceTo(100);
  expect(fx.contains(circle)).toBe(false);
  expect(fx.querySelector('path')).not.toBeNull();
  avatar.setState('idle');
  display.advanceTo(150);
  expect(fx.childElementCount).toBe(0);
});

it.each(['before', 'after'])('clears completion effects when focus is lost %s settling to idle', async (blur) => {
  const sdk = await loadCompanionPortraitSdk();
  const raf = installManualRaf();
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  const host = document.body.appendChild(document.createElement('span'));
  const avatar = acquireCompanionPortraitHub(sdk, 'surface:first').mount(host, 'cat');
  const fx = sdk.PARTNER_MAP.cat.bindRig(host).fx!;
  avatar.setState('done', { poke: false });
  raf.step(16);
  expect(fx.querySelector('path')).not.toBeNull();

  if (blur === 'after') avatar.setState('idle');
  focus.mockReturnValue(false);
  window.dispatchEvent(new Event('blur'));
  if (blur === 'before') avatar.setState('idle');
  raf.step(32);
  expect(fx.childElementCount).toBe(0);
  expect(raf.pendingCount()).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});
