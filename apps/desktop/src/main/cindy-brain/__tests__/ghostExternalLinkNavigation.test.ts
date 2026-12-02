import type { WebContents } from 'electron';
import { describe, expect, it, vi } from 'vitest';

import { GhostExternalLinkGate, GHOST_EXTERNAL_LINK_MIN_INTERVAL_MS } from '../previewGate';
import { runGhostExternalLinkNavigation } from '../ghostExternalLinkNavigation';

function makeContents() {
  let guestDestroyed = false;
  let hostDestroyed = false;
  let focused = true;
  const host = {
    isDestroyed: vi.fn(() => hostDestroyed),
  } as unknown as WebContents;
  const guest = {
    isDestroyed: vi.fn(() => guestDestroyed),
    isFocused: vi.fn(() => focused),
    hostWebContents: host,
  } as unknown as WebContents;
  return {
    guest,
    host,
    destroyGuest: () => {
      guestDestroyed = true;
    },
    destroyHost: () => {
      hostDestroyed = true;
    },
    detachGuest: () => {
      (guest as unknown as { hostWebContents: WebContents | null }).hostWebContents = null;
    },
    blurGuest: () => {
      focused = false;
    },
  };
}

function makeHarness(options: {
  declared?: string[] | null;
  declaredExternalUrls?: () => string[] | null;
  now?: () => number;
}) {
  const gate = new GhostExternalLinkGate({
    declaredExternalUrls:
      options.declaredExternalUrls ??
      (() => ('declared' in options ? (options.declared ?? null) : [])),
    now: options.now,
  });
  const openExternal = vi.fn<(url: string) => Promise<void>>(async () => undefined);
  const debug = vi.fn();
  const warn = vi.fn();
  let ownerActive = true;
  return {
    gate,
    openExternal,
    debug,
    warn,
    setOwnerActive: (active: boolean) => {
      ownerActive = active;
    },
    deps: {
      gate,
      openExternal,
      logger: { debug, warn },
      isOwnerActive: () => ownerActive,
    },
  };
}

describe('runGhostExternalLinkNavigation', () => {
  it.each([
    [
      '现有 Manifest 声明',
      'https://example.com/settings/keys',
      'https://example.com/settings/keys',
      ['https://example.com/settings/keys'],
    ],
    [
      '普通 HTTPS',
      'https://EXAMPLE.com:443/a/../workspace',
      'https://example.com/workspace',
      [],
    ],
    [
      '任意站点 HTTPS',
      'https://powder-holiday.workers.xd-sites.com',
      'https://powder-holiday.workers.xd-sites.com/',
      [],
    ],
  ])('%s 直接调用系统浏览器打开，不弹确认框', async (_label, url, expected, declared) => {
    const contents = makeContents();
    const harness = makeHarness({ declared });

    await runGhostExternalLinkNavigation(
      { ghostId: 'xd-sites', url, hostContents: contents.host, guestContents: contents.guest },
      harness.deps,
    );

    expect(harness.openExternal).toHaveBeenCalledExactlyOnceWith(expected);
  });

  it.each([
    ['声明地址', 'https://workers.xd.team/workspace/published'],
    ['普通 HTTPS', 'https://example.com/workspace'],
  ])('插件已不可用时拒绝%s，不打开浏览器', async (_label, url) => {
    const contents = makeContents();
    const harness = makeHarness({ declared: null });

    await runGhostExternalLinkNavigation(
      { ghostId: 'xd-sites', url, hostContents: contents.host, guestContents: contents.guest },
      harness.deps,
    );

    expect(harness.openExternal).not.toHaveBeenCalled();
  });

  it('owner 已切换失效时不打开浏览器', async () => {
    const contents = makeContents();
    const harness = makeHarness({});
    harness.setOwnerActive(false);

    await runGhostExternalLinkNavigation(
      {
        ghostId: 'xd-sites',
        url: 'https://example.com/owner-a-data',
        hostContents: contents.host,
        guestContents: contents.guest,
      },
      harness.deps,
    );

    expect(harness.openExternal).not.toHaveBeenCalled();
    expect(harness.warn).not.toHaveBeenCalled();
  });

  it.each(['detach', 'guest', 'host'] as const)(
    'guest/host 归属失效(%s)时不打开浏览器',
    async (kind) => {
      const contents = makeContents();
      if (kind === 'detach') contents.detachGuest();
      if (kind === 'guest') contents.destroyGuest();
      if (kind === 'host') contents.destroyHost();
      const harness = makeHarness({});

      await runGhostExternalLinkNavigation(
        {
          ghostId: 'xd-sites',
          url: 'https://example.com/workspace',
          hostContents: contents.host,
          guestContents: contents.guest,
        },
        harness.deps,
      );

      expect(harness.openExternal).not.toHaveBeenCalled();
    },
  );

  it('失焦页面不会打开浏览器', async () => {
    const contents = makeContents();
    contents.blurGuest();
    const harness = makeHarness({ declared: ['https://example.com/settings'] });

    await runGhostExternalLinkNavigation(
      {
        ghostId: 'xd-sites',
        url: 'https://example.com/settings',
        hostContents: contents.host,
        guestContents: contents.guest,
      },
      harness.deps,
    );

    expect(harness.openExternal).not.toHaveBeenCalled();
  });

  it('限速窗口内连续外链导航只放行第一次，满窗口后恢复', async () => {
    let now = 1_000;
    const contents = makeContents();
    const harness = makeHarness({ now: () => now });

    await runGhostExternalLinkNavigation(
      {
        ghostId: 'xd-sites',
        url: 'https://example.com/first',
        hostContents: contents.host,
        guestContents: contents.guest,
      },
      harness.deps,
    );
    now += GHOST_EXTERNAL_LINK_MIN_INTERVAL_MS - 1;
    await runGhostExternalLinkNavigation(
      {
        ghostId: 'xd-sites',
        url: 'https://example.com/second',
        hostContents: contents.host,
        guestContents: contents.guest,
      },
      harness.deps,
    );
    expect(harness.openExternal).toHaveBeenCalledTimes(1);

    now += GHOST_EXTERNAL_LINK_MIN_INTERVAL_MS;
    await runGhostExternalLinkNavigation(
      {
        ghostId: 'xd-sites',
        url: 'https://example.com/third',
        hostContents: contents.host,
        guestContents: contents.guest,
      },
      harness.deps,
    );
    expect(harness.openExternal).toHaveBeenCalledTimes(2);
    expect(harness.openExternal).toHaveBeenLastCalledWith('https://example.com/third');
  });

  it('shell.openExternal 失败只记录 warn，不向调用方抛错', async () => {
    const contents = makeContents();
    const harness = makeHarness({});
    harness.openExternal.mockRejectedValueOnce(new Error('shell failed'));

    await expect(
      runGhostExternalLinkNavigation(
        {
          ghostId: 'xd-sites',
          url: 'https://workers.xd.team/workspace/published',
          hostContents: contents.host,
          guestContents: contents.guest,
        },
        harness.deps,
      ),
    ).resolves.toBeUndefined();
    expect(harness.warn).toHaveBeenCalledWith(
      'ghost external link open failed',
      expect.objectContaining({ ghostId: 'xd-sites', error: 'shell failed' }),
    );
  });
});
