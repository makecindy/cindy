/** @vitest-environment jsdom */

import { describe, expect, it, vi } from 'vitest';

import {
  buildGhostPluginSettingsThemeCss,
  buildGhostMainViewThemeCss,
  buildGhostSettingsThemeCss,
  buildGhostThemeCss,
  buildGhostThemeVarsBlock,
  createGhostThemeInjector,
  isSafeGhostThemeValue,
  observeHostTheme,
  type ThemeInjectableWebview,
} from '../ghostPanelTheme';

function mockWebview(): ThemeInjectableWebview & {
  insertCSS: ReturnType<typeof vi.fn>;
  removeInsertedCSS: ReturnType<typeof vi.fn>;
} {
  let n = 0;
  return {
    insertCSS: vi.fn(async () => `key-${++n}`),
    removeInsertedCSS: vi.fn(async () => {}),
  };
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

it.each(['light', 'dark'].flatMap(scheme =>
  ['data-wallpaper-active', 'data-desktop-background'].map(attribute => [scheme, attribute]),
))('main-view canvas follows the background without fading controls (%s, %s)', async (scheme, attribute) => {
  const frame = document.createElement('iframe');
  document.body.append(frame);
  const guest = frame.contentWindow!;
  guest.document.head.innerHTML = '<style>html, body { background-color: rgb(30, 30, 30); } input { background-color: rgb(60, 60, 60); }</style>';
  guest.document.body.innerHTML = '<input>';
  document.documentElement.style.colorScheme = scheme;
  let key = 0;
  const styles = new Map<string, HTMLStyleElement>();
  const injector = createGhostThemeInjector({
    async insertCSS(css) {
      const style = guest.document.createElement('style');
      style.textContent = css;
      guest.document.head.append(style);
      const id = String(++key);
      styles.set(id, style);
      return id;
    },
    async removeInsertedCSS(id) { styles.get(id)?.remove(); styles.delete(id); },
  }, buildGhostMainViewThemeCss);
  const unobserve = observeHostTheme(injector.inject);
  const background = (element: Element) => guest.getComputedStyle(element).backgroundColor;
  try {
    injector.onDomReady();
    await flush();
    const canvas = guest.document.documentElement;
    const body = guest.document.body;
    const input = body.querySelector('input')!;
    const original = [background(canvas), background(body), background(input)];
    document.documentElement.setAttribute(attribute, 'true');
    await flush();
    expect(background(canvas)).toBe('rgba(0, 0, 0, 0)');
    expect(background(body)).toBe('rgba(0, 0, 0, 0)');
    expect(background(input)).toBe(original[2]);
    expect(styles.size).toBe(1);
    document.documentElement.removeAttribute(attribute);
    await flush();
    expect([background(canvas), background(body), background(input)]).toEqual(original);
  } finally {
    unobserve();
    injector.dispose();
    frame.remove();
    document.documentElement.removeAttribute(attribute);
    document.documentElement.style.colorScheme = '';
  }
});

describe('createGhostThemeInjector · webview 主题注入状态机', () => {
  it('token 文本没变就不重复灌(换肤监听误触发去重)', async () => {
    const webview = mockWebview();
    const injector = createGhostThemeInjector(webview, () => 'body { background: red; }');
    injector.inject();
    injector.inject();
    injector.inject();
    await flush();
    expect(webview.insertCSS).toHaveBeenCalledTimes(1);
  });

  it('token 变了 → 重灌并移除旧 key', async () => {
    const webview = mockWebview();
    let css = 'a';
    const injector = createGhostThemeInjector(webview, () => css);
    injector.inject();
    await flush();
    css = 'b';
    injector.inject();
    await flush();
    expect(webview.insertCSS).toHaveBeenCalledTimes(2);
    expect(webview.removeInsertedCSS).toHaveBeenCalledWith('key-1');
  });

  it('回归:dom-ready(拖动换位触发整页重载)后即使 css 未变也必须重灌', async () => {
    const webview = mockWebview();
    const injector = createGhostThemeInjector(webview, () => 'same-css');
    injector.onDomReady();
    await flush();
    injector.onDomReady();
    await flush();
    expect(webview.insertCSS).toHaveBeenCalledTimes(2);
    expect(webview.removeInsertedCSS).not.toHaveBeenCalled();
  });

  it('dispose 后一切静默', async () => {
    const webview = mockWebview();
    const injector = createGhostThemeInjector(webview, () => 'css');
    injector.dispose();
    injector.inject();
    injector.onDomReady();
    await flush();
    expect(webview.insertCSS).not.toHaveBeenCalled();
  });

  it('旧请求失败不会让已注入的相同主题失去去重', async () => {
    const webview = mockWebview();
    const first = Promise.withResolvers<string>();
    webview.insertCSS.mockReturnValueOnce(first.promise);
    let css = 'light';
    const injector = createGhostThemeInjector(webview, () => css);
    injector.inject();
    css = 'dark';
    injector.inject();
    await flush();
    css = 'light';
    injector.inject();
    await flush();

    first.reject(new Error('Guest detached'));
    await flush();
    injector.inject();

    expect(webview.insertCSS).toHaveBeenCalledTimes(3);
  });

  it('旧请求晚于新主题完成时只移除旧请求的样式', async () => {
    const webview = mockWebview();
    const first = Promise.withResolvers<string>();
    webview.insertCSS.mockReturnValueOnce(first.promise);
    let css = 'light';
    const injector = createGhostThemeInjector(webview, () => css);
    injector.inject();
    css = 'dark';
    injector.inject();
    await flush();

    first.resolve('old-key');
    await flush();

    expect(webview.removeInsertedCSS).toHaveBeenCalledExactlyOnceWith('old-key');
  });

  it('旧页面的注入结果不会移除新页面的样式', async () => {
    const webview = mockWebview();
    const previousDocument = Promise.withResolvers<string>();
    webview.insertCSS.mockReturnValueOnce(previousDocument.promise);
    const injector = createGhostThemeInjector(webview, () => 'light');
    injector.onDomReady();
    injector.onDomReady();
    await flush();

    previousDocument.resolve('old-document-key');
    await flush();

    expect(webview.removeInsertedCSS).not.toHaveBeenCalled();
  });

  it('insertCSS 同步抛出未附着异常时不外泄，且附着后可重试注入', async () => {
    const webview = mockWebview();
    webview.insertCSS
      .mockImplementationOnce(() => {
        throw new Error(
          'The WebView must be attached to the DOM and the dom-ready event emitted before this method can be called.',
        );
      })
      .mockResolvedValueOnce('key-1');
    const injector = createGhostThemeInjector(webview, () => 'body { color: red; }');

    expect(() => injector.inject()).not.toThrow();
    await flush();
    expect(() => injector.inject()).not.toThrow();
    await flush();
    expect(webview.insertCSS).toHaveBeenCalledTimes(2);
  });
});

describe('isSafeGhostThemeValue · 注入值合法性守卫(纵深防御)', () => {
  it('放行正常主题色 / 长度值', () => {
    for (const v of ['#1a1a1a', '#fff', 'rgba(0,0,0,0.5)', 'hsl(60 12% 97%)', 'white', '12px']) {
      expect(isSafeGhostThemeValue(v)).toBe(true);
    }
  });

  it('否决能破 <style> / 声明上下文的字符', () => {
    for (const v of [
      'red</style><script>',
      'a{}',
      'x;color:red',
      '@import url(x)',
      'a\\3c b',
      'foo<bar',
      'y}z',
    ]) {
      expect(isSafeGhostThemeValue(v)).toBe(false);
    }
  });
});

function withDomStubs(
  run: () => void,
  opts: { colorScheme?: string; dark?: boolean; tokenValue?: (token: string) => string } = {},
): void {
  vi.stubGlobal('document', {
    documentElement: {
      classList: { contains: (cls: string) => cls === 'dark' && opts.dark === true },
    },
  });
  vi.stubGlobal('getComputedStyle', () => ({
    getPropertyValue: (token: string) => opts.tokenValue?.(token) ?? '',
    colorScheme: opts.colorScheme,
  }));
  try {
    run();
  } finally {
    vi.unstubAllGlobals();
  }
}

describe('注入基线 CSS(幽灵 token 防线 + 设置区卡片色对齐)', () => {
  it('面板基线:背景 fallback 链 --panel-bg → --surface(--panel-bg 已注册 alias 到 surface,fallback 作纵深兜底)', () => {
    withDomStubs(() => {
      expect(buildGhostThemeCss()).toContain('background: var(--panel-bg, var(--surface))');
    });
  });

  it('panel-bg 已进 Ghost 注入白名单:读到现值时注入块含 --panel-bg(历史幽灵补注册后,沙箱面板与宿主同源)', () => {
    withDomStubs(
      () => {
        expect(buildGhostThemeCss()).toContain('--panel-bg: var(--surface)');
      },
      { tokenValue: (token) => (token === '--panel-bg' ? 'var(--surface)' : '') },
    );
  });

  it('面板下发功能性 motion token,插件无需硬编码交互与 spinner 时长', () => {
    withDomStubs(
      () => {
        const css = buildGhostThemeCss();
        expect(css).toContain('--motion-fast: 150ms');
        expect(css).toContain('--motion-spinner-cycle: 1000ms');
      },
      {
        tokenValue: (token) =>
          token === '--motion-fast' ? '150ms' : token === '--motion-spinner-cycle' ? '1000ms' : '',
      },
    );
  });

  it('向插件沙箱页透传 --focus-ring-soft，使插件表单可复用柔和聚焦环', () => {
    withDomStubs(
      () => {
        for (const css of [
          buildGhostThemeVarsBlock(),
          buildGhostThemeCss(),
          buildGhostSettingsThemeCss(),
          buildGhostPluginSettingsThemeCss(),
        ]) {
          expect(css).toContain('--focus-ring: #417CDD;');
          expect(css).toContain('--focus-ring-soft: rgba(65, 124, 221, 0.5);');
        }
      },
      {
        tokenValue: (token) =>
          token === '--focus-ring'
            ? '#417CDD'
            : token === '--focus-ring-soft'
              ? 'rgba(65, 124, 221, 0.5)'
              : '',
      },
    );
  });

  it('设置区基线:背景 = 宿主设置卡片色(与相邻卡片无缝),fallback --surface', () => {
    withDomStubs(() => {
      expect(buildGhostSettingsThemeCss()).toContain(
        'background: var(--settings-theme-card-bg, var(--surface))',
      );
    });
  });

  it('设置区基线:宿主设置页与 Plugin 详情页都把 placeholder 明确画成空值提示', () => {
    withDomStubs(() => {
      for (const css of [buildGhostSettingsThemeCss(), buildGhostPluginSettingsThemeCss()]) {
        expect(css).toContain('input::placeholder, textarea::placeholder');
        expect(css).toContain('color: var(--text-placeholder)');
        expect(css).toContain('opacity: 0.45');
        expect(css).toContain('font-weight: 400');
      }
    });
  });
});

describe('沙箱页明暗档下发(color-scheme,双模式门槛)', () => {
  it('宿主 root 是 dark → 变量块下发 color-scheme: dark', () => {
    withDomStubs(
      () => {
        expect(buildGhostThemeVarsBlock()).toContain('color-scheme: dark;');
      },
      { colorScheme: 'dark' },
    );
  });

  it('宿主 root 是 light → 变量块下发 color-scheme: light', () => {
    withDomStubs(
      () => {
        expect(buildGhostThemeVarsBlock()).toContain('color-scheme: light;');
      },
      { colorScheme: 'light' },
    );
  });

  it('computed 值不可直接下发时(normal / 多值 / 缺失)回落 root 的 dark class', () => {
    for (const colorScheme of ['normal', 'light dark', undefined]) {
      withDomStubs(
        () => {
          expect(buildGhostThemeVarsBlock()).toContain('color-scheme: dark;');
        },
        { colorScheme, dark: true },
      );
      withDomStubs(
        () => {
          expect(buildGhostThemeVarsBlock()).toContain('color-scheme: light;');
        },
        { colorScheme, dark: false },
      );
    }
  });

  it('computed 原文不透传:未知值收敛成两个字面量之一,不落进注入 CSS', () => {
    withDomStubs(
      () => {
        const block = buildGhostThemeVarsBlock();
        expect(block).not.toContain('dark light');
        expect(block).toContain('color-scheme: light;');
      },
      { colorScheme: 'dark light', dark: false },
    );
  });

  it('四条注入路径(面板 / 设置区 / Plugin 详情 / 卡片变量块)都带明暗档', () => {
    withDomStubs(
      () => {
        for (const css of [
          buildGhostThemeCss(),
          buildGhostSettingsThemeCss(),
          buildGhostPluginSettingsThemeCss(),
          buildGhostThemeVarsBlock(),
        ]) {
          expect(css).toContain('color-scheme: dark;');
        }
      },
      { colorScheme: 'dark' },
    );
  });

  it('lets the plugin detail card show through the default guest canvas', () => {
    withDomStubs(() => {
      const detail = buildGhostPluginSettingsThemeCss();
      expect(detail).toContain(':where(html, body) { background-color: transparent; }');
      expect(detail).not.toContain('background:');
      expect(buildGhostSettingsThemeCss()).toContain('background: var(--settings-theme-card-bg, var(--surface))');
    });
  });

  it('token 全空也不产出空变量块:卡片 srcDoc 按非空决定是否注 <style>,空了明暗档就丢', () => {
    withDomStubs(
      () => {
        expect(buildGhostThemeVarsBlock().trim()).not.toBe(':root {  }');
        expect(buildGhostThemeVarsBlock()).toContain('color-scheme: light;');
      },
      { colorScheme: 'light' },
    );
  });

  it('只有明暗档变化(颜色 token 未变)也必须重灌:CSS 文本随之变,去重挡不住', async () => {
    const webview = mockWebview();
    let scheme = 'light';
    const injector = createGhostThemeInjector(webview, () =>
      withCapturedCss(() => buildGhostThemeVarsBlock(), scheme),
    );
    injector.inject();
    await flush();
    scheme = 'dark';
    injector.inject();
    await flush();
    expect(webview.insertCSS).toHaveBeenCalledTimes(2);
    expect(webview.insertCSS).toHaveBeenLastCalledWith(
      expect.stringContaining('color-scheme: dark;'),
    );
  });
});

function withCapturedCss(build: () => string, colorScheme: string): string {
  let css = '';
  withDomStubs(
    () => {
      css = build();
    },
    { colorScheme },
  );
  return css;
}
