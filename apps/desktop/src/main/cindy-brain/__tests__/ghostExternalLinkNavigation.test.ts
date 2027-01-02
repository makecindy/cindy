import type { BrowserWindow, WebContents } from 'electron';
import { describe, expect, it, vi } from 'vitest';

import type { WindowConfirmOptions } from '../../mainConfirmation';
import { GhostExternalLinkGate, GHOST_EXTERNAL_LINK_MIN_INTERVAL_MS } from '../previewGate';
import {
  isAllowedGhostInAppDeepLinkRoute,
  isAllowedGhostInAppDeepLinkType,
  runGhostExternalLinkNavigation,
  runGhostInAppLinkNavigation,
} from '../ghostExternalLinkNavigation';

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
  confirmed?: boolean;
}) {
  const gate = new GhostExternalLinkGate({
    declaredExternalUrls:
      options.declaredExternalUrls ??
      (() => ('declared' in options ? (options.declared ?? null) : [])),
    now: options.now,
  });
  let ownerDestroyed = false;
  const owner = {
    isDestroyed: vi.fn(() => ownerDestroyed),
  } as unknown as BrowserWindow;
  const resolveOwner = vi.fn<(hostContents: WebContents) => BrowserWindow | null>(() => owner);
  const confirmInWindow = vi.fn<
    (owner: BrowserWindow, options: WindowConfirmOptions) => Promise<boolean>
  >(async () => options.confirmed ?? false);
  const openExternal = vi.fn<(url: string) => Promise<void>>(async () => undefined);
  const debug = vi.fn();
  const warn = vi.fn();
  let ownerActive = true;
  const translate = vi.fn((key: string) => {
    const labels: Record<string, string> = {
      'ghostPanel.externalLinkConfirm.title': '是否要 Cindy 打开外部网站',
      'ghostPanel.externalLinkConfirm.message': '是否要 Cindy 打开外部网站',
      'ghostPanel.externalLinkConfirm.open': '打开网站',
      'ghostPanel.externalLinkConfirm.cancel': '取消',
    };
    return labels[key] ?? key;
  });
  return {
    gate,
    owner,
    resolveOwner,
    confirmInWindow,
    openExternal,
    debug,
    warn,
    translate,
    destroyOwner: () => {
      ownerDestroyed = true;
    },
    setOwnerActive: (active: boolean) => {
      ownerActive = active;
    },
    deps: {
      gate,
      resolveOwner,
      confirmInWindow,
      openExternal,
      translate,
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
      ['https://example.com/settings/keys'],
    ],
    ['固定授信主机', 'https://workers.xd.team/workspace/published', []],
  ])('%s 直接调用系统浏览器，不弹确认框', async (_label, url, declared) => {
    const contents = makeContents();
    const harness = makeHarness({ declared });

    await runGhostExternalLinkNavigation(
      { ghostId: 'xd-sites', url, hostContents: contents.host, guestContents: contents.guest },
      harness.deps,
    );

    expect(harness.openExternal).toHaveBeenCalledWith(url);
    expect(harness.confirmInWindow).not.toHaveBeenCalled();
    expect(harness.resolveOwner).not.toHaveBeenCalled();
  });

  it.each([
    ['固定授信主机', 'https://workers.xd.team/workspace/published'],
    ['普通 HTTPS', 'https://example.com/workspace'],
  ])('插件已不可用时拒绝%s，不打开也不弹窗', async (_label, url) => {
    const contents = makeContents();
    const harness = makeHarness({ declared: null });

    await runGhostExternalLinkNavigation(
      { ghostId: 'xd-sites', url, hostContents: contents.host, guestContents: contents.guest },
      harness.deps,
    );

    expect(harness.openExternal).not.toHaveBeenCalled();
    expect(harness.confirmInWindow).not.toHaveBeenCalled();
    expect(harness.resolveOwner).not.toHaveBeenCalled();
  });

  it('普通 HTTPS 把准确配置挂到发起 webview 的实际宿主窗口', async () => {
    const contents = makeContents();
    const harness = makeHarness({ confirmed: false });

    await runGhostExternalLinkNavigation(
      {
        ghostId: 'xd-sites',
        url: 'https://EXAMPLE.com:443/a/../workspace',
        hostContents: contents.host,
        guestContents: contents.guest,
      },
      harness.deps,
    );

    expect(harness.resolveOwner).toHaveBeenCalledWith(contents.host);
    expect(harness.confirmInWindow).toHaveBeenCalledWith(harness.owner, {
      title: '是否要 Cindy 打开外部网站',
      message: '是否要 Cindy 打开外部网站',
      detail: 'https://example.com/workspace',
      confirmText: '打开网站',
      cancelText: '取消',
    } satisfies WindowConfirmOptions);
    expect(harness.openExternal).not.toHaveBeenCalled();
  });

  it('主窗口、侧栏独立窗口与 detached panel 都按各自 hostContents 解析 owner', async () => {
    const surfaces = ['main', 'sidebar', 'detached'] as const;
    const entries = surfaces.map((surface) => {
      const contents = makeContents();
      const owner = {
        surface,
        isDestroyed: vi.fn(() => false),
      } as unknown as BrowserWindow;
      return { surface, contents, owner };
    });
    const ownerByHost = new Map(entries.map(({ contents, owner }) => [contents.host, owner]));
    const gate = new GhostExternalLinkGate({ declaredExternalUrls: () => [] });
    const resolveOwner = vi.fn(
      (hostContents: WebContents) => ownerByHost.get(hostContents) ?? null,
    );
    const confirmInWindow = vi.fn(async () => false);
    const openExternal = vi.fn(async () => undefined);
    const deps = {
      gate,
      resolveOwner,
      confirmInWindow,
      openExternal,
      translate: (key: string) => key,
      logger: { debug: vi.fn(), warn: vi.fn() },
      isOwnerActive: () => true,
    };

    for (const { surface, contents, owner } of entries) {
      await runGhostExternalLinkNavigation(
        {
          ghostId: `xd-sites-${surface}`,
          url: `https://${surface}.example.com/workspace`,
          hostContents: contents.host,
          guestContents: contents.guest,
        },
        deps,
      );
      expect(resolveOwner).toHaveBeenLastCalledWith(contents.host);
      expect(confirmInWindow).toHaveBeenLastCalledWith(owner, expect.any(Object));
    }

    expect(confirmInWindow).toHaveBeenCalledTimes(entries.length);
    expect(openExternal).not.toHaveBeenCalled();
  });

  it.each([
    ['打开', true, 1],
    ['取消', false, 0],
  ])('%s 后只按选择决定是否打开弹窗展示的不可变 URL', async (_label, confirmed, opens) => {
    const contents = makeContents();
    const harness = makeHarness({ confirmed });

    await runGhostExternalLinkNavigation(
      {
        ghostId: 'xd-sites',
        url: 'https://EXAMPLE.com:443/a/../workspace',
        hostContents: contents.host,
        guestContents: contents.guest,
      },
      harness.deps,
    );

    expect(harness.openExternal).toHaveBeenCalledTimes(opens);
    if (opens === 1)
      expect(harness.openExternal).toHaveBeenCalledWith('https://example.com/workspace');
  });

  it.each(['guest', 'host', 'owner'] as const)('%s 在确认期间销毁后不打开', async (target) => {
    const contents = makeContents();
    const harness = makeHarness({ confirmed: true });
    harness.confirmInWindow.mockImplementationOnce(async () => {
      if (target === 'guest') contents.destroyGuest();
      if (target === 'host') contents.destroyHost();
      if (target === 'owner') harness.destroyOwner();
      return true;
    });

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
  });

  it('确认期间插件撤权后不打开，并释放确认防重入状态', async () => {
    let now = 1_000;
    let available = true;
    const contents = makeContents();
    const harness = makeHarness({
      now: () => now,
      confirmed: true,
      declaredExternalUrls: () => (available ? [] : null),
    });
    harness.confirmInWindow.mockImplementationOnce(async () => {
      available = false;
      return true;
    });

    await runGhostExternalLinkNavigation(
      {
        ghostId: 'xd-sites',
        url: 'https://example.com/first',
        hostContents: contents.host,
        guestContents: contents.guest,
      },
      harness.deps,
    );

    expect(harness.openExternal).not.toHaveBeenCalled();

    available = true;
    now += GHOST_EXTERNAL_LINK_MIN_INTERVAL_MS;
    await runGhostExternalLinkNavigation(
      {
        ghostId: 'xd-sites',
        url: 'https://example.com/second',
        hostContents: contents.host,
        guestContents: contents.guest,
      },
      harness.deps,
    );

    expect(harness.confirmInWindow).toHaveBeenCalledTimes(2);
  });

  it('owner 在确认期间切换后，即使旧确认返回打开也不执行', async () => {
    const contents = makeContents();
    const harness = makeHarness({});
    let finishDialog!: (value: boolean) => void;
    harness.confirmInWindow.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishDialog = resolve;
        }),
    );

    const pending = runGhostExternalLinkNavigation(
      {
        ghostId: 'xd-sites',
        url: 'https://example.com/owner-a-data',
        hostContents: contents.host,
        guestContents: contents.guest,
      },
      harness.deps,
    );
    await vi.waitFor(() => expect(harness.confirmInWindow).toHaveBeenCalledOnce());

    harness.setOwnerActive(false);
    finishDialog(true);
    await pending;

    expect(harness.openExternal).not.toHaveBeenCalled();
    expect(harness.warn).not.toHaveBeenCalled();
  });

  it('guest 已脱离原宿主时不弹窗也不打开', async () => {
    const contents = makeContents();
    contents.detachGuest();
    const harness = makeHarness({ confirmed: true });

    await runGhostExternalLinkNavigation(
      {
        ghostId: 'xd-sites',
        url: 'https://example.com/workspace',
        hostContents: contents.host,
        guestContents: contents.guest,
      },
      harness.deps,
    );

    expect(harness.confirmInWindow).not.toHaveBeenCalled();
    expect(harness.openExternal).not.toHaveBeenCalled();
  });

  it('无法解析实际宿主 BrowserWindow 时 fail closed 并释放确认状态', async () => {
    let now = 1_000;
    const contents = makeContents();
    const harness = makeHarness({ now: () => now });
    harness.resolveOwner.mockReturnValue(null);

    await runGhostExternalLinkNavigation(
      {
        ghostId: 'xd-sites',
        url: 'https://example.com/first',
        hostContents: contents.host,
        guestContents: contents.guest,
      },
      harness.deps,
    );
    now += GHOST_EXTERNAL_LINK_MIN_INTERVAL_MS;
    await runGhostExternalLinkNavigation(
      {
        ghostId: 'xd-sites',
        url: 'https://example.com/second',
        hostContents: contents.host,
        guestContents: contents.guest,
      },
      harness.deps,
    );

    expect(harness.resolveOwner).toHaveBeenCalledTimes(2);
    expect(harness.confirmInWindow).not.toHaveBeenCalled();
  });

  it('dialog 异常仍释放同一 ghost 的确认防重入状态', async () => {
    let now = 1_000;
    const contents = makeContents();
    const harness = makeHarness({ now: () => now });
    harness.confirmInWindow.mockRejectedValueOnce(new Error('dialog failed'));

    await runGhostExternalLinkNavigation(
      {
        ghostId: 'xd-sites',
        url: 'https://example.com/first',
        hostContents: contents.host,
        guestContents: contents.guest,
      },
      harness.deps,
    );
    now += GHOST_EXTERNAL_LINK_MIN_INTERVAL_MS;
    await runGhostExternalLinkNavigation(
      {
        ghostId: 'xd-sites',
        url: 'https://example.com/second',
        hostContents: contents.host,
        guestContents: contents.guest,
      },
      harness.deps,
    );

    expect(harness.confirmInWindow).toHaveBeenCalledTimes(2);
    expect(harness.warn).toHaveBeenCalledWith(
      'ghost external link confirmation failed',
      expect.objectContaining({ ghostId: 'xd-sites', error: 'dialog failed' }),
    );
  });

  it('同一 ghost 确认进行中拒绝重入，不显示第二个 dialog', async () => {
    let now = 1_000;
    const contents = makeContents();
    const harness = makeHarness({ now: () => now });
    let finishDialog!: (value: boolean) => void;
    harness.confirmInWindow.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishDialog = resolve;
        }),
    );

    const first = runGhostExternalLinkNavigation(
      {
        ghostId: 'xd-sites',
        url: 'https://example.com/first',
        hostContents: contents.host,
        guestContents: contents.guest,
      },
      harness.deps,
    );
    await vi.waitFor(() => expect(harness.confirmInWindow).toHaveBeenCalledOnce());
    now += GHOST_EXTERNAL_LINK_MIN_INTERVAL_MS;
    await runGhostExternalLinkNavigation(
      {
        ghostId: 'xd-sites',
        url: 'https://example.com/second',
        hostContents: contents.host,
        guestContents: contents.guest,
      },
      harness.deps,
    );

    expect(harness.confirmInWindow).toHaveBeenCalledOnce();
    finishDialog(false);
    await first;
  });

  it('确认框结束后立即释放防重入，不等待 shell.openExternal 完成', async () => {
    let now = 1_000;
    const contents = makeContents();
    const harness = makeHarness({ now: () => now, confirmed: true });
    let finishOpen!: () => void;
    harness.openExternal.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishOpen = resolve;
        }),
    );

    const first = runGhostExternalLinkNavigation(
      {
        ghostId: 'xd-sites',
        url: 'https://example.com/first',
        hostContents: contents.host,
        guestContents: contents.guest,
      },
      harness.deps,
    );
    await vi.waitFor(() => expect(harness.openExternal).toHaveBeenCalledOnce());
    now += GHOST_EXTERNAL_LINK_MIN_INTERVAL_MS;
    await runGhostExternalLinkNavigation(
      {
        ghostId: 'xd-sites',
        url: 'https://example.com/second',
        hostContents: contents.host,
        guestContents: contents.guest,
      },
      harness.deps,
    );

    expect(harness.confirmInWindow).toHaveBeenCalledTimes(2);
    finishOpen();
    await first;
  });

  it('失焦页面不会直接打开或弹窗', async () => {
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

    expect(harness.confirmInWindow).not.toHaveBeenCalled();
    expect(harness.openExternal).not.toHaveBeenCalled();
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

  it('同区插件分享链接原地解析为应用内深链，不弹外部确认框且释放防重入状态', async () => {
    let now = 1_000;
    const contents = makeContents();
    const harness = makeHarness({ now: () => now, confirmed: true });
    let finishResolve!: (value: string | null) => void;
    const resolveInAppShareDeepLink = vi.fn(
      () =>
        new Promise<string | null>((resolve) => {
          finishResolve = resolve;
        }),
    );
    const openInAppDeepLink = vi.fn();
    const deps = { ...harness.deps, resolveInAppShareDeepLink, openInAppDeepLink };

    const pending = runGhostExternalLinkNavigation(
      {
        ghostId: 'xd-sites',
        url: 'https://share.cindy.com.cn/s/' + 'a'.repeat(32),
        hostContents: contents.host,
        guestContents: contents.guest,
      },
      deps,
    );
    await vi.waitFor(() => expect(resolveInAppShareDeepLink).toHaveBeenCalledOnce());

    now += GHOST_EXTERNAL_LINK_MIN_INTERVAL_MS;
    await runGhostExternalLinkNavigation(
      {
        ghostId: 'xd-sites',
        url: 'https://example.com/blocked-while-resolving',
        hostContents: contents.host,
        guestContents: contents.guest,
      },
      deps,
    );
    expect(harness.confirmInWindow).not.toHaveBeenCalled();

    finishResolve('cindy://plugin/c123456789012345678901234');
    await pending;

    expect(openInAppDeepLink).toHaveBeenCalledExactlyOnceWith('cindy://plugin/c123456789012345678901234');
    expect(harness.confirmInWindow).not.toHaveBeenCalled();
    expect(harness.openExternal).not.toHaveBeenCalled();

    resolveInAppShareDeepLink.mockResolvedValueOnce(null);
    now += GHOST_EXTERNAL_LINK_MIN_INTERVAL_MS;
    await runGhostExternalLinkNavigation(
      {
        ghostId: 'xd-sites',
        url: 'https://example.com/after-release',
        hostContents: contents.host,
        guestContents: contents.guest,
      },
      deps,
    );
    expect(harness.confirmInWindow).toHaveBeenCalledOnce();
    expect(harness.openExternal).toHaveBeenCalledWith('https://example.com/after-release');
  });

  it('分享链接解析失败或返回 null 时回退到普通外部网站确认框', async () => {
    let now = 1_000;
    const contents = makeContents();
    const harness = makeHarness({ now: () => now, confirmed: true });
    const resolveInAppShareDeepLink = vi
      .fn<(url: string) => Promise<string | null>>()
      .mockRejectedValueOnce(new Error('network error'))
      .mockResolvedValueOnce(null);
    const openInAppDeepLink = vi.fn();
    const deps = { ...harness.deps, resolveInAppShareDeepLink, openInAppDeepLink };

    await runGhostExternalLinkNavigation(
      {
        ghostId: 'xd-sites',
        url: 'https://share.cindy.com.cn/s/' + 'b'.repeat(32),
        hostContents: contents.host,
        guestContents: contents.guest,
      },
      deps,
    );
    now += GHOST_EXTERNAL_LINK_MIN_INTERVAL_MS;
    await runGhostExternalLinkNavigation(
      {
        ghostId: 'xd-sites',
        url: 'https://share.cindy.app/s/' + 'c'.repeat(32),
        hostContents: contents.host,
        guestContents: contents.guest,
      },
      deps,
    );

    expect(openInAppDeepLink).not.toHaveBeenCalled();
    expect(harness.confirmInWindow).toHaveBeenCalledTimes(2);
    expect(harness.openExternal).toHaveBeenCalledTimes(2);
    expect(harness.debug).toHaveBeenCalledWith(
      'ghost share link resolution failed',
      expect.objectContaining({ ghostId: 'xd-sites', error: 'network error' }),
    );
  });

  it.each(['detach', 'host', 'owner', 'inactive', 'unavailable'] as const)(
    '分享链接解析期间 %s 后不执行应用内跳转也不弹确认框',
    async (reason) => {
      let available = true;
      const contents = makeContents();
      const harness = makeHarness({
        confirmed: true,
        declaredExternalUrls: () => (available ? [] : null),
      });
      const openInAppDeepLink = vi.fn();
      const resolveInAppShareDeepLink = vi.fn(async () => {
        if (reason === 'detach') contents.detachGuest();
        if (reason === 'host') contents.destroyHost();
        if (reason === 'owner') harness.destroyOwner();
        if (reason === 'inactive') harness.setOwnerActive(false);
        if (reason === 'unavailable') available = false;
        return 'cindy://plugin/c123456789012345678901234';
      });

      await runGhostExternalLinkNavigation(
        {
          ghostId: 'xd-sites',
          url: 'https://share.cindy.com.cn/s/' + 'd'.repeat(32),
          hostContents: contents.host,
          guestContents: contents.guest,
        },
        { ...harness.deps, resolveInAppShareDeepLink, openInAppDeepLink },
      );

      expect(openInAppDeepLink).not.toHaveBeenCalled();
      expect(harness.confirmInWindow).not.toHaveBeenCalled();
      expect(harness.openExternal).not.toHaveBeenCalled();
    },
  );
});

describe('runGhostInAppLinkNavigation', () => {
  it('路由前置校验仅放行 4 类白名单前缀，在调用 parseDeepLink 之前拒绝 provider/import 等有状态路由', () => {
    for (const allowed of [
      'cindy://plugin/c123456789012345678901234',
      'xdt-maker://plugin/c123456789012345678901234',
      'cindy://plugin-share/' + 'a'.repeat(32),
      'cindy://plugins',
      'cindy://plugins/art',
      'cindy://group-thread/00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000002/00000000-0000-4000-8000-000000000003',
    ]) {
      expect(isAllowedGhostInAppDeepLinkRoute(allowed)).toBe(true);
    }
    for (const denied of [
      'cindy://provider/import?data=abc',
      'cindy://ask?prompt=hello',
      'cindy://chat-invite/' + 'a'.repeat(43),
      'cindy://settings/providers',
      'cindy://plugins-evil/art',
      'cindy://plugin',
      'cindy://plugin-share',
      'https://share.cindy.com.cn/s/' + 'a'.repeat(32),
    ]) {
      expect(isAllowedGhostInAppDeepLinkRoute(denied)).toBe(false);
    }
  });

  it('白名单类型仅包含只读应用内导航，拒绝高敏感操作深链', () => {
    for (const allowed of ['plugin', 'local-plugin-share', 'installed-plugin', 'chat-message']) {
      expect(isAllowedGhostInAppDeepLinkType(allowed)).toBe(true);
    }
    for (const denied of [
      'ask',
      'chat-invite',
      'chat-invite-malformed',
      'public-group',
      'shared-task-join',
      'provider-share-join',
      'device-share-join',
      'session',
      'project',
      'new-session',
      'share-import',
      'provider-import',
      'settings',
      'settings-navigation',
      'plugin-engine-settings',
      'device-management',
      'gift-card',
      'focus',
    ]) {
      expect(isAllowedGhostInAppDeepLinkType(denied)).toBe(false);
    }
  });

  it('持焦点、属主活跃且命中白名单的深链原地打开，异常记录 warn 不抛出', () => {
    let now = 1_000;
    const contents = makeContents();
    const openInAppDeepLink = vi.fn();
    const debug = vi.fn();
    const warn = vi.fn();
    const gate = new GhostExternalLinkGate({
      declaredExternalUrls: () => [],
      isAllowedInAppUrl: (url) => url.startsWith('cindy://plugin/'),
      now: () => now,
    });
    let ownerActive = true;
    const deps = {
      gate,
      openInAppDeepLink,
      logger: { debug, warn },
      isOwnerActive: () => ownerActive,
    };

    runGhostInAppLinkNavigation(
      {
        ghostId: 'xd-sites',
        url: 'CINDY://plugin/c123456789012345678901234',
        hostContents: contents.host,
        guestContents: contents.guest,
      },
      deps,
    );
    expect(openInAppDeepLink).toHaveBeenCalledExactlyOnceWith('cindy://plugin/c123456789012345678901234');

    now += GHOST_EXTERNAL_LINK_MIN_INTERVAL_MS;
    runGhostInAppLinkNavigation(
      {
        ghostId: 'xd-sites',
        url: 'cindy://ask?prompt=hi',
        hostContents: contents.host,
        guestContents: contents.guest,
      },
      deps,
    );
    expect(openInAppDeepLink).toHaveBeenCalledTimes(1);
    expect(debug).toHaveBeenCalledWith('ghost in-app link rejected', {
      ghostId: 'xd-sites',
      reason: 'bad-url',
    });

    openInAppDeepLink.mockImplementationOnce(() => {
      throw new Error('dispatch failed');
    });
    now += GHOST_EXTERNAL_LINK_MIN_INTERVAL_MS;
    expect(() =>
      runGhostInAppLinkNavigation(
        {
          ghostId: 'xd-sites',
          url: 'cindy://plugin/c123456789012345678901234',
          hostContents: contents.host,
          guestContents: contents.guest,
        },
        deps,
      ),
    ).not.toThrow();
    expect(warn).toHaveBeenCalledWith('ghost in-app link open failed', {
      ghostId: 'xd-sites',
      error: 'dispatch failed',
    });

    ownerActive = false;
    now += GHOST_EXTERNAL_LINK_MIN_INTERVAL_MS;
    runGhostInAppLinkNavigation(
      {
        ghostId: 'xd-sites',
        url: 'cindy://plugin/c123456789012345678901234',
        hostContents: contents.host,
        guestContents: contents.guest,
      },
      deps,
    );
    expect(openInAppDeepLink).toHaveBeenCalledTimes(2);

    ownerActive = true;
    contents.detachGuest();
    now += GHOST_EXTERNAL_LINK_MIN_INTERVAL_MS;
    runGhostInAppLinkNavigation(
      {
        ghostId: 'xd-sites',
        url: 'cindy://plugin/c123456789012345678901234',
        hostContents: contents.host,
        guestContents: contents.guest,
      },
      deps,
    );
    expect(openInAppDeepLink).toHaveBeenCalledTimes(2);
  });
});
