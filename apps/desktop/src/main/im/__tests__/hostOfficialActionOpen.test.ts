import { describe, expect, it } from 'vitest';
import {
  assertTrustedOfficialActionSender,
  openHostOfficialProviderAction,
  validateOfficialProviderActionUrl,
} from '../hostOfficialActionOpen.js';

function makeEvent(options: { destroyed?: boolean; frameDestroyed?: boolean; detached?: boolean; subframe?: boolean } = {}) {
  const mainFrame = {
    detached: options.detached ?? false,
    isDestroyed: () => options.frameDestroyed ?? false,
  };
  const subframe = {
    detached: false,
    isDestroyed: () => false,
  };
  return {
    sender: {
      mainFrame,
      isDestroyed: () => options.destroyed ?? false,
    },
    senderFrame: options.subframe ? subframe : mainFrame,
  };
}

describe('hostOfficialActionOpen', () => {
  it('accepts strictly validated provider action URLs and rejects arbitrary or cross-provider URLs', () => {
    const validTelegramToken = 'a'.repeat(43);
    expect(validateOfficialProviderActionUrl('telegram', `https://t.me/cindy_test_bot?start=${validTelegramToken}`))
      .toBe(`https://t.me/cindy_test_bot?start=${validTelegramToken}`);
    expect(validateOfficialProviderActionUrl('x', 'https://x.com/cindy_test_bot'))
      .toBe('https://x.com/cindy_test_bot');
    expect(validateOfficialProviderActionUrl('feishu', 'https://applink.feishu.cn/client/bot/open?appId=cli_a1b2c3d4e5f67890'))
      .toBe('https://applink.feishu.cn/client/bot/open?appId=cli_a1b2c3d4e5f67890');
    expect(validateOfficialProviderActionUrl('discord', 'https://discord.com/oauth2/authorize?client_id=123456789012345678'))
      .toBe('https://discord.com/oauth2/authorize?client_id=123456789012345678');

    for (const bad of [
      'https://evil.example/phish',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'http://t.me/cindy_test_bot',
      '',
    ]) {
      expect(() => validateOfficialProviderActionUrl('telegram', bad)).toThrow();
      expect(() => validateOfficialProviderActionUrl('feishu', bad)).toThrow();
    }
    expect(() => validateOfficialProviderActionUrl('feishu', 'https://t.me/cindy_test_bot')).toThrow();
  });

  it('opens only validated provider URLs for trusted main frames under matching owner and live signal', async () => {
    const opened: string[] = [];
    const owner = { dataOwnerId: 'owner-1', ownerGeneration: 1 };
    const controller = new AbortController();
    const event = makeEvent();

    const result = await openHostOfficialProviderAction({
      request: async () => ({
        ok: true,
        provider: 'feishu',
        action: 'provider',
        url: 'https://applink.feishu.cn/client/bot/open?appId=cli_a1b2c3d4e5f67890',
      }),
      readOwner: () => owner,
      admit: () => assertTrustedOfficialActionSender(event, () => true),
      signal: controller.signal,
      openExternal: async url => { opened.push(url); },
    });

    expect(result).toEqual({ ok: true });
    expect(opened).toEqual(['https://applink.feishu.cn/client/bot/open?appId=cli_a1b2c3d4e5f67890']);
  });

  it('refuses untrusted windows, subframes, owner changes, aborts, providers without links, and forged URLs without opening', async () => {
    const opened: string[] = [];
    const openExternal = async (url: string) => { opened.push(url); };

    await expect(openHostOfficialProviderAction({
      request: async () => ({ ok: true, provider: 'telegram', action: 'connect', url: 'https://t.me/cindy_bot?start=1' }),
      readOwner: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1 }),
      admit: () => assertTrustedOfficialActionSender(makeEvent({ subframe: true }), () => true),
      signal: new AbortController().signal,
      openExternal,
    })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    await expect(openHostOfficialProviderAction({
      request: async () => ({ ok: true, provider: 'telegram', action: 'connect', url: 'https://t.me/cindy_bot?start=1' }),
      readOwner: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1 }),
      admit: () => assertTrustedOfficialActionSender(makeEvent(), () => false),
      signal: new AbortController().signal,
      openExternal,
    })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    let currentOwner = { dataOwnerId: 'owner-1', ownerGeneration: 1 };
    await expect(openHostOfficialProviderAction({
      request: async () => {
        currentOwner = { dataOwnerId: 'owner-2', ownerGeneration: 2 };
        return { ok: true, provider: 'telegram', action: 'connect', url: 'https://t.me/cindy_bot?start=1' };
      },
      readOwner: () => currentOwner,
      admit: () => assertTrustedOfficialActionSender(makeEvent(), () => true),
      signal: new AbortController().signal,
      openExternal,
    })).rejects.toMatchObject({ code: 'OWNER_CHANGED' });

    const abort = new AbortController();
    await expect(openHostOfficialProviderAction({
      request: async () => {
        abort.abort();
        return { ok: true, provider: 'telegram', action: 'connect', url: 'https://t.me/cindy_bot?start=1' };
      },
      readOwner: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1 }),
      admit: () => assertTrustedOfficialActionSender(makeEvent(), () => true),
      signal: abort.signal,
      openExternal,
    })).rejects.toThrow();

    for (const provider of ['wecom', 'dingtalk']) {
      await expect(openHostOfficialProviderAction({
        request: async () => ({ ok: true, provider, action: 'connect', url: 'https://t.me/cindy_bot?start=1' }),
        readOwner: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1 }),
        admit: () => assertTrustedOfficialActionSender(makeEvent(), () => true),
        signal: new AbortController().signal,
        openExternal,
      })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    }

    await expect(openHostOfficialProviderAction({
      request: async () => ({ ok: true, provider: 'telegram', action: 'connect', url: 'https://evil.example/open' }),
      readOwner: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1 }),
      admit: () => assertTrustedOfficialActionSender(makeEvent(), () => true),
      signal: new AbortController().signal,
      openExternal,
    })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });

    expect(opened).toEqual([]);
  });
});
