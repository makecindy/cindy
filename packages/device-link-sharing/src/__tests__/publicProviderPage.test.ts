import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { agentNetInvitationAsset, providerShareInvitationScript } from '../pages.js';

const legacyToken = 'A'.repeat(43);
const relayToken = 'an2.fixture';
const publicPath = '/api/agent-net/provider-share/join';
const origin = 'https://relay.example.test';
const android = { userAgent: 'Mozilla/5.0 (Linux; Android 15)', platform: 'Linux', maxTouchPoints: 5 };
const iphone = { userAgent: 'Mozilla/5.0 (iPhone)', platform: 'iPhone', maxTouchPoints: 5 };
const ipad = { userAgent: 'Mozilla/5.0 (Macintosh)', platform: 'MacIntel', maxTouchPoints: 5 };
const mac = { userAgent: 'Mozilla/5.0 (Macintosh)', platform: 'MacIntel', maxTouchPoints: 0 };

function openPage(href: string, browser: typeof mac, blockLaunch = false, script = String(agentNetInvitationAsset('provider-share', 'join.js')?.body)) {
  const copy = vi.fn();
  const launch = vi.fn<(url: string) => void>(() => { if (blockLaunch) throw new Error('Browser requires a gesture'); });
  const timers: Array<() => void> = [];
  const elements = Object.fromEntries(
    ['actions', 'open', 'copy', 'download', 'fallbackBefore', 'title', 'intro', 'status', 'alternate', 'alternateOpen'].map(id => [
      id, { hidden: id === 'actions' || id === 'alternate', href: '', textContent: '', click: undefined as undefined | (() => Promise<void>),
        addEventListener(_type: string, listener: () => Promise<void>) { this.click = listener; } },
    ]),
  );
  runInNewContext(script, {
    URL, encodeURIComponent,
    location: { get href() { return href; }, set href(value: string) { launch(value); } },
    navigator: { ...browser, language: 'en', clipboard: { writeText: copy } },
    document: { documentElement: {}, getElementById: (id: string) => elements[id] },
    setTimeout: (handler: () => void) => timers.push(handler),
  });
  return { elements, launch, copy, timers };
}

describe('public device share invitation', () => {
  const path = '/api/agent-net/device-share/join';
  const script = String(agentNetInvitationAsset('device-share', 'join.js')?.body);
  it('preserves relay prefixes and offers a copy fallback when launch is blocked', async () => {
    const href = origin + '/prefix' + path + '#' + relayToken;
    const { elements, launch, copy } = openPage(href, mac, true, script);
    const link = new URL(elements.open.href);
    expect(link.hostname + link.pathname).toBe('device-share/join');
    expect(link.searchParams.get('server')).toBe(origin + '/prefix');
    expect(link.searchParams.get('invitation')).toBe(relayToken);
    expect(launch).toHaveBeenCalledWith(link.href);
    await elements.copy.click!();
    expect(copy).toHaveBeenCalledWith(href);
  });
  it.each([origin + publicPath + '#' + relayToken, origin + path + '#' + relayToken + '?app=other',
    'http://bad.example' + path + '#' + relayToken])('rejects invalid device invitations', href => {
    expect(openPage(href, mac, false, script).launch).not.toHaveBeenCalled();
  });
});

describe('public provider share invitation', () => {
  it.each([
    [android, '?app=cindycn', 'cindycn', 'https://cindy.com.cn'],
    [iphone, '?app=cindy', 'cindy', 'https://cindy.app'],
    [ipad, '', 'cindy', 'https://cindy.app'],
    [android, '?app=cindydev', 'cindydev', 'https://cindy.app'],
    [mac, '?app=cindycn', 'cindy', 'https://cindy.com.cn'],
    [mac, '?app=cindydev', 'cindy', 'https://cindy.app'],
  ])('opens the expected app for %o and %s', (browser, hint, scheme, download) => {
    const { elements, launch } = openPage(origin + publicPath + '#' + relayToken + hint, browser);
    const link = new URL(elements.open.href);
    expect(link.protocol).toBe(scheme + ':');
    expect(link.hostname + link.pathname).toBe('provider-share/join');
    expect(link.searchParams.get('invitation')).toBe(relayToken);
    expect(link.searchParams.get('server')).toBe(origin);
    expect(elements.actions.hidden).toBe(false);
    expect(elements.open.hidden).toBe(false);
    expect(elements.download.href).toBe(download);
    expect(elements.alternate.hidden).toBe(browser === mac);
    expect(launch).toHaveBeenCalledExactlyOnceWith(elements.open.href);
  });

  it.each([
    ['cindycn', 'cindy', 'Open Cindy Global'],
    ['cindy', 'cindycn', 'Open Cindy Mainland China'],
  ])('offers the other production app when a %s invitation is sent across regions', (app, alternate, label) => {
    const { elements, launch } = openPage(origin + publicPath + '#' + relayToken + '?app=' + app, android);
    const link = new URL(elements.alternateOpen.href);
    expect(link.protocol).toBe(alternate + ':');
    expect(link.searchParams.get('invitation')).toBe(relayToken);
    expect(link.searchParams.get('server')).toBe(origin);
    expect(elements.alternateOpen.textContent).toBe(label);
    expect(launch).toHaveBeenCalledExactlyOnceWith(elements.open.href);
  });

  it('keeps the open button and original share link if the browser blocks automatic launch', async () => {
    const href = origin + publicPath + '#' + relayToken + '?app=cindycn';
    const { elements, launch, copy, timers } = openPage(href, android, true);
    timers.forEach(handler => handler());
    expect(launch).toHaveBeenCalledOnce();
    expect(elements.open.hidden).toBe(false);
    expect(elements.intro.textContent).toContain('tap Open Cindy');
    await elements.copy.click?.();
    expect(copy).toHaveBeenCalledExactlyOnceWith(href);
  });

  it.each(['?app=https', '?app=cindycn?extra=true'])('does not launch for an invalid hint %s', hint => {
    const { elements, launch } = openPage(origin + publicPath + '#' + relayToken + hint, android);
    expect(launch).not.toHaveBeenCalled();
    expect(elements.actions.hidden).toBe(true);
  });

  it('preserves legacy routes and the server prefix', () => {
    const { launch } = openPage(origin + '/legacy/provider-share/join#' + legacyToken + '?app=cindycn', android, false, providerShareInvitationScript);
    const link = new URL(launch.mock.calls[0][0]);
    expect(link.protocol).toBe('cindycn:');
    expect(link.searchParams.get('invitation')).toBe(legacyToken);
    expect(link.searchParams.get('server')).toBe(origin + '/legacy');
  });
});
