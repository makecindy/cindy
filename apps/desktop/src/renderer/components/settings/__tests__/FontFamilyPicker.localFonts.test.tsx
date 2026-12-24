// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppearanceFontResource } from '@/../shared/pluginAppearance';
import zhCN from '@/i18n/locales/zh-CN/common.json';
import { FontFamilyPicker } from '../FontFamilyPicker';
import { resetLocalFontFamiliesCache } from '../localFonts';

const glyphProbe = vi.hoisted(() => ({
  usable: true,
  brokenFamilies: new Set<string>(),
}));

vi.mock('../localFonts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../localFonts')>();
  return {
    ...actual,
    familyHasUsableGlyphs: (family: string) => {
      if (!glyphProbe.usable) return false;
      return !glyphProbe.brokenFamilies.has(family.trim().toLowerCase());
    },
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'zh-CN' },
    t: (key: string, options?: { count?: number }) => {
      const value = key
        .split('.')
        .reduce<unknown>(
          (current, part) =>
            current && typeof current === 'object'
              ? (current as Record<string, unknown>)[part]
              : undefined,
          zhCN,
        );
      if (typeof value !== 'string') return key;
      return options?.count === undefined
        ? value
        : value.replace('{{count}}', String(options.count));
    },
  }),
}));

const INSTALLED_FONTS = [
  { family: 'Helvetica Neue', fullName: 'Helvetica Neue', postscriptName: 'HelveticaNeue' },
  { family: 'PingFang SC', fullName: 'PingFang SC Regular', postscriptName: 'PingFangSC-Regular' },
  {
    family: 'JetBrains Mono',
    fullName: 'JetBrains Mono Regular',
    postscriptName: 'JetBrainsMono-Regular',
  },
];

function renderPicker(
  props: {
    value?: string;
    resource?: AppearanceFontResource;
    previewSample?: string;
    previewLanguage?: string;
    onChange?: (family: string) => void;
  } = {},
) {
  const onChange = props.onChange ?? vi.fn();
  const view = render(
    <FontFamilyPicker
      ariaLabel="选择界面字体"
      value={props.value ?? ''}
      resource={props.resource}
      presets={[]}
      previewSample={props.previewSample ?? '预览样例 Sample'}
      previewLanguage={props.previewLanguage}
      previewFallbackFamily="var(--app-font-ui-default)"
      onChange={onChange}
    />,
  );
  return { ...view, onChange };
}

function openPicker() {
  fireEvent.click(screen.getByRole('button', { name: '选择界面字体' }));
}

function stubLocalFonts(impl: () => Promise<unknown>) {
  const spy = vi.fn(function (this: unknown) {
    if (this !== window) {
      throw new TypeError('Illegal invocation');
    }
    return impl();
  });
  vi.stubGlobal('queryLocalFonts', spy);
  return spy;
}

beforeEach(() => {
  resetLocalFontFamiliesCache();
  glyphProbe.usable = true;
  glyphProbe.brokenFamilies.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetLocalFontFamiliesCache();
});

describe('FontFamilyPicker 本机字体浏览', () => {
  it('挂载时不请求本机字体，点击「浏览本机字体」才请求一次', async () => {
    const spy = stubLocalFonts(async () => INSTALLED_FONTS);
    renderPicker();

    expect(spy).not.toHaveBeenCalled();

    openPicker();
    fireEvent.click(screen.getByRole('button', { name: '浏览本机字体' }));
    await screen.findByRole('option', { name: 'PingFang SC' });
    expect(spy).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '选择界面字体' }));
    openPicker();
    fireEvent.click(screen.getByRole('button', { name: '浏览本机字体' }));
    await screen.findByRole('option', { name: 'PingFang SC' });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('预览区由默认字体栈隐形基准层自然撑高（无魔法高度裁切），表层绝对定位切换预览字体不影响外框尺寸', async () => {
    stubLocalFonts(async () => INSTALLED_FONTS);
    const uiView = renderPicker({ previewSample: '单行界面预览 ABC 123' });
    openPicker();

    const sizer = screen.getByTestId('font-family-preview-sizer');
    const live = screen.getByTestId('font-family-preview-live');
    expect(sizer.style.fontFamily).toBe('var(--app-font-ui-default)');
    expect(live.className).toContain('absolute inset-0');

    fireEvent.click(screen.getByRole('button', { name: '浏览本机字体' }));
    const pingOption = await screen.findByRole('option', { name: 'PingFang SC' });
    fireEvent.mouseEnter(pingOption);
    expect(sizer.style.fontFamily).toBe('var(--app-font-ui-default)');
    expect(live.style.fontFamily).toContain('PingFang SC');

    uiView.unmount();
    cleanup();

    renderPicker({
      previewSample: '// line 1\nconst x = 1;\nconsole.log(x);\nif (x) return;',
      previewLanguage: 'typescript',
    });
    openPicker();
    const codePreview = screen.getByTestId('font-family-preview');
    const codeSizer = screen.getByTestId('font-family-preview-sizer');
    const codeLive = screen.getByTestId('font-family-preview-live');
    const codeElement = codeLive.querySelector('code');
    expect(codePreview.className).not.toMatch(/\bh-\[\d+px\]/);
    expect(codeSizer.className).toContain('whitespace-pre');
    expect(codeLive.className).toContain('overflow-x-auto');
    expect(codeElement?.className).not.toContain('overflow-hidden');
  });

  it('采用二级视图切换：进入浏览自动聚焦搜索框，Esc 与返回按钮先退回一级面板', async () => {
    stubLocalFonts(async () => INSTALLED_FONTS);
    renderPicker();

    openPicker();
    expect(screen.getByPlaceholderText('输入字体名称，如 Arial')).toBeTruthy();
    expect(screen.queryByPlaceholderText('搜索本机字体')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '浏览本机字体' }));
    const searchInput = await screen.findByPlaceholderText('搜索本机字体');
    expect(screen.queryByPlaceholderText('输入字体名称，如 Arial')).toBeNull();
    expect(document.activeElement).toBe(searchInput);

    fireEvent.keyDown(searchInput, { key: 'Escape' });
    expect(screen.getByPlaceholderText('输入字体名称，如 Arial')).toBeTruthy();
    expect(screen.queryByPlaceholderText('搜索本机字体')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '浏览本机字体' }));
    await screen.findByPlaceholderText('搜索本机字体');
    fireEvent.click(screen.getByRole('button', { name: '浏览本机字体' }));
    expect(screen.getByPlaceholderText('输入字体名称，如 Arial')).toBeTruthy();
  });

  it('枚举时自动剔除系统内部与纯符号陷阱字体，支持中英检索与前缀优先排序', async () => {
    stubLocalFonts(async () => [
      { family: '.LastResort' },
      { family: 'LastResort' },
      { family: 'Wingdings' },
      { family: 'Apple Braille' },
      { family: 'Bodoni Ornaments' },
      { family: 'Winter Sans' },
      { family: 'PingFang HK' },
      { family: 'PingFang SC' },
      { family: 'Source Han Sans SC' },
      { family: 'Inter' },
    ]);
    const { onChange } = renderPicker();

    openPicker();
    fireEvent.click(screen.getByRole('button', { name: '浏览本机字体' }));
    const searchInput = await screen.findByPlaceholderText('搜索本机字体');

    const allLabels = screen.getAllByRole('option').map((el) => el.getAttribute('aria-label'));
    expect(allLabels).not.toContain('.LastResort');
    expect(allLabels).not.toContain('LastResort');
    expect(allLabels).not.toContain('Wingdings');
    expect(allLabels).not.toContain('Apple Braille');
    expect(allLabels).not.toContain('Bodoni Ornaments');

    fireEvent.change(searchInput, { target: { value: 'inter' } });
    const interMatches = screen.getAllByRole('option');
    expect(interMatches.map((el) => el.getAttribute('aria-label'))).toEqual([
      'Inter',
      'Winter Sans',
    ]);

    fireEvent.change(searchInput, { target: { value: '思源黑体' } });
    expect(screen.getAllByRole('option').map((el) => el.getAttribute('aria-label'))).toEqual([
      'Source Han Sans SC',
    ]);

    fireEvent.change(searchInput, { target: { value: '苹方' } });
    const pingMatches = screen.getAllByRole('option');
    expect(pingMatches.map((el) => el.getAttribute('aria-label'))).toEqual([
      'PingFang SC',
      'PingFang HK',
    ]);

    fireEvent.click(pingMatches[0]);
    expect(onChange).toHaveBeenCalledWith('"PingFang SC"');
  });

  it('本机列表选中和预览单个字体（含数字开头如 0xProto）均添加转义 CSS 引号，同时保留手填字体栈', async () => {
    stubLocalFonts(async () => [
      { family: '0xProto' },
      { family: 'Weird "Font"' },
    ]);
    const onChange = vi.fn();
    renderPicker({ onChange });

    openPicker();
    fireEvent.click(screen.getByRole('button', { name: '浏览本机字体' }));
    const protoOption = await screen.findByRole('option', { name: '0xProto' });
    const preview = screen.getByTestId('font-family-preview-live');

    fireEvent.mouseEnter(protoOption);
    expect(preview.style.fontFamily).toBe('"0xProto", var(--app-font-ui-default)');

    fireEvent.click(protoOption);
    expect(onChange).toHaveBeenCalledWith('"0xProto"');

    onChange.mockClear();
    openPicker();
    fireEvent.change(screen.getByPlaceholderText('输入字体名称，如 Arial'), {
      target: { value: '-apple-system, "Segoe UI"' },
    });
    fireEvent.click(screen.getByRole('button', { name: '应用字体' }));
    expect(onChange).toHaveBeenCalledWith('-apple-system, "Segoe UI"');

    onChange.mockClear();
    openPicker();
    fireEvent.change(screen.getByPlaceholderText('输入字体名称，如 Arial'), {
      target: { value: '-apple-system' },
    });
    fireEvent.click(screen.getByRole('button', { name: '应用字体' }));
    expect(onChange).toHaveBeenCalledWith('-apple-system');

    onChange.mockClear();
    openPicker();
    fireEvent.change(screen.getByPlaceholderText('输入字体名称，如 Arial'), {
      target: { value: 'BlinkMacSystemFont' },
    });
    fireEvent.click(screen.getByRole('button', { name: '应用字体' }));
    expect(onChange).toHaveBeenCalledWith('BlinkMacSystemFont');

    onChange.mockClear();
    openPicker();
    fireEvent.change(screen.getByPlaceholderText('输入字体名称，如 Arial'), {
      target: { value: 'VAR(--my-font)' },
    });
    fireEvent.click(screen.getByRole('button', { name: '应用字体' }));
    expect(onChange).toHaveBeenCalledWith('VAR(--my-font)');
  });

  it('直接禁止选用缺失可用字形或纯符号的坏字体（列表点击、键盘 Enter 与手填均硬拦截）', async () => {
    glyphProbe.brokenFamilies.add('迷你简汉真广标');
    stubLocalFonts(async () => [
      { family: '迷你简汉真广标' },
      { family: 'PingFang SC' },
    ]);
    const { onChange } = renderPicker();

    openPicker();

    fireEvent.change(screen.getByPlaceholderText('输入字体名称，如 Arial'), {
      target: { value: 'Wingdings' },
    });
    fireEvent.click(screen.getByRole('button', { name: '应用字体' }));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe(
      '该字体缺少可用的基础字形（会显示为方块或符号），无法选用',
    );

    fireEvent.click(screen.getByRole('button', { name: '浏览本机字体' }));
    const searchInput = await screen.findByRole('combobox', { name: '搜索本机字体' });
    const brokenOption = await screen.findByRole('option', { name: '迷你简汉真广标' });

    fireEvent.click(brokenOption);
    expect(onChange).not.toHaveBeenCalled();
    expect(brokenOption.getAttribute('aria-disabled')).toBe('true');
    const browseAlert = screen.getByRole('alert');
    expect(browseAlert.textContent).toBe(
      '该字体缺少可用的基础字形（会显示为方块或符号），无法选用',
    );
    expect(browseAlert.parentElement).toBe(screen.getByTestId('local-font-browser'));
    expect(browseAlert.className).not.toContain('absolute');

    fireEvent.keyDown(searchInput, { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.change(searchInput, { target: { value: 'zzz' } });
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.change(searchInput, { target: { value: '' } });

    const validOption = screen.getByRole('option', { name: 'PingFang SC' });
    fireEvent.mouseEnter(validOption);
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(validOption);
    expect(onChange).toHaveBeenCalledWith('"PingFang SC"');
  });

  it('二级面板严格锁定一级内容区高度，一二级切换、搜索缩窄或 0 命中均保持 0px 高度变化', async () => {
    stubLocalFonts(async () => INSTALLED_FONTS);
    renderPicker();

    openPicker();
    const rootBody = screen.getByTestId('font-picker-root-body');
    Object.defineProperty(rootBody, 'offsetHeight', { configurable: true, value: 237 });

    fireEvent.click(screen.getByRole('button', { name: '浏览本机字体' }));
    const searchInput = await screen.findByPlaceholderText('搜索本机字体');
    const browserPanel = screen.getByTestId('local-font-browser');
    const listbox = screen.getByRole('listbox', { name: '浏览本机字体' });

    expect(browserPanel.style.height).toBe('237px');
    expect(listbox.style.maxHeight).toBe('');

    fireEvent.change(searchInput, { target: { value: 'ping' } });
    expect(screen.getAllByRole('option')).toHaveLength(1);
    expect(browserPanel.style.height).toBe('237px');

    fireEvent.change(searchInput, { target: { value: 'no-such-font-xyz' } });
    expect(screen.getByText('没有匹配的字体')).toBeTruthy();
    expect(browserPanel.style.height).toBe('237px');
  });

  it('虚拟滚动支持 600+ 家族无截断，打开即定位到已应用字体并维护 aria-setsize/posinset', async () => {
    const largeFonts = Array.from({ length: 600 }, (_, index) => ({
      family: `Font ${String(index + 1).padStart(3, '0')}`,
    }));
    stubLocalFonts(async () => largeFonts);
    renderPicker({ value: 'Font 420' });

    openPicker();
    fireEvent.click(screen.getByRole('button', { name: '浏览本机字体' }));

    const selectedOption = await screen.findByRole('option', { name: 'Font 420' });
    expect(selectedOption.getAttribute('aria-selected')).toBe('true');
    expect(selectedOption.getAttribute('aria-setsize')).toBe('600');
    expect(selectedOption.getAttribute('aria-posinset')).toBe('420');

    const renderedOptions = screen.getAllByRole('option');
    expect(renderedOptions.length).toBeLessThan(40);
  });

  it('支持键盘 ↑↓ 切换高亮与实时预览、Enter 选中，并拦截 IME 输入法组词按键', async () => {
    stubLocalFonts(async () => INSTALLED_FONTS);
    const { onChange } = renderPicker();

    openPicker();
    fireEvent.click(screen.getByRole('button', { name: '浏览本机字体' }));
    const searchInput = await screen.findByRole('combobox', { name: '搜索本机字体' });
    const preview = screen.getByTestId('font-family-preview-live');

    fireEvent.keyDown(searchInput, { key: 'ArrowDown' });
    expect(preview.style.fontFamily).toContain('JetBrains Mono');

    fireEvent.keyDown(searchInput, { key: 'Enter', isComposing: true, keyCode: 229 });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(searchInput, { key: 'Escape', isComposing: true, keyCode: 229 });
    expect(screen.getByRole('combobox', { name: '搜索本机字体' })).toBeTruthy();

    fireEvent.keyDown(searchInput, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('"JetBrains Mono"');
  });

  it('滚轮快速滚动期间抑制悬停预览风暴，真实移动光标后恢复预览', async () => {
    stubLocalFonts(async () => INSTALLED_FONTS);
    renderPicker({ value: 'Helvetica Neue' });

    openPicker();
    fireEvent.click(screen.getByRole('button', { name: '浏览本机字体' }));
    const pingOption = await screen.findByRole('option', { name: 'PingFang SC' });
    const listbox = screen.getByRole('listbox', { name: '浏览本机字体' });
    const preview = screen.getByTestId('font-family-preview-live');

    fireEvent.wheel(listbox);
    fireEvent.mouseEnter(pingOption);
    expect(preview.style.fontFamily).toContain('Helvetica Neue');

    fireEvent.mouseMove(pingOption, { clientX: 48, clientY: 96 });
    expect(preview.style.fontFamily).toContain('PingFang SC');

    fireEvent.mouseLeave(listbox);
    expect(preview.style.fontFamily).toContain('Helvetica Neue');
  });

  it('弹层外壳锁定默认界面字体栈作为逃生舱，不受异常全局字体污染', () => {
    stubLocalFonts(async () => INSTALLED_FONTS);
    renderPicker({ value: '迷你简汉真广标' });

    openPicker();
    const preview = screen.getByTestId('font-family-preview');
    const live = screen.getByTestId('font-family-preview-live');
    const popoverRoot = preview.parentElement?.parentElement;
    expect(popoverRoot?.style.fontFamily).toBe('var(--app-font-ui-default)');
    expect(live.style.fontFamily).toContain('迷你简汉真广标');
  });

  it('权限被拒（返回空数组）时停在一级面板按「无法检测」提示，仍可直接手填应用', async () => {
    stubLocalFonts(async () => []);
    const { onChange } = renderPicker();

    openPicker();
    fireEvent.click(screen.getByRole('button', { name: '浏览本机字体' }));
    await screen.findByText('无法读取本机字体列表，仍可手动输入字体名称');
    expect(screen.queryByText('没有匹配的字体')).toBeNull();

    fireEvent.change(screen.getByPlaceholderText('输入字体名称，如 Arial'), {
      target: { value: 'PingFang SC' },
    });
    fireEvent.click(screen.getByRole('button', { name: '应用字体' }));
    expect(onChange).toHaveBeenCalledWith('"PingFang SC"');
  });

  it('接口抛错时同样降级为「无法检测」，不影响自由输入', async () => {
    stubLocalFonts(async () => {
      throw new Error('NotAllowedError');
    });
    renderPicker();

    openPicker();
    fireEvent.click(screen.getByRole('button', { name: '浏览本机字体' }));
    await screen.findByText('无法读取本机字体列表，仍可手动输入字体名称');
    expect(screen.getByPlaceholderText('输入字体名称，如 Arial')).toBeTruthy();
  });

  it('未命中的单个名称（含直接手填中文别名）给出提示，字体栈不参与校验', async () => {
    stubLocalFonts(async () => INSTALLED_FONTS);

    const missing = renderPicker({ value: '苹方' });
    openPicker();
    fireEvent.click(screen.getByRole('button', { name: '浏览本机字体' }));
    await screen.findByRole('option', { name: 'PingFang SC' });
    await waitFor(() =>
      expect(screen.getByText('未在本机列表中找到该字体，可能使用后备字体')).toBeTruthy(),
    );

    missing.unmount();
    cleanup();

    renderPicker({ value: 'PingFang SC' });
    openPicker();
    fireEvent.click(screen.getByRole('button', { name: '浏览本机字体' }));
    await screen.findByRole('option', { name: 'PingFang SC' });
    await waitFor(() =>
      expect(screen.queryByText('未在本机列表中找到该字体，可能使用后备字体')).toBeNull(),
    );

    cleanup();

    renderPicker({ value: '-apple-system, "Segoe UI"' });
    openPicker();
    fireEvent.click(screen.getByRole('button', { name: '浏览本机字体' }));
    await screen.findByRole('option', { name: 'PingFang SC' });
    await waitFor(() =>
      expect(screen.queryByText('未在本机列表中找到该字体，可能使用后备字体')).toBeNull(),
    );

    cleanup();

    renderPicker({ value: '-apple-system' });
    openPicker();
    fireEvent.click(screen.getByRole('button', { name: '浏览本机字体' }));
    await screen.findByRole('option', { name: 'PingFang SC' });
    await waitFor(() =>
      expect(screen.queryByText('未在本机列表中找到该字体，可能使用后备字体')).toBeNull(),
    );

    cleanup();

    renderPicker({ value: 'VAR(--my-font)' });
    openPicker();
    fireEvent.click(screen.getByRole('button', { name: '浏览本机字体' }));
    await screen.findByRole('option', { name: 'PingFang SC' });
    await waitFor(() =>
      expect(screen.queryByText('未在本机列表中找到该字体，可能使用后备字体')).toBeNull(),
    );
  });

  it('历史配置已存有缺字形字体时字段下方给出提示，字体栈不提示', async () => {
    stubLocalFonts(async () => INSTALLED_FONTS);
    glyphProbe.usable = false;

    renderPicker({ value: '迷你简汉真广标' });
    await waitFor(() =>
      expect(
        screen.getByText('该字体缺少可用的基础字形（会显示为方块或符号），无法选用'),
      ).toBeTruthy(),
    );

    cleanup();
    vi.useFakeTimers();
    try {
      renderPicker({ value: '-apple-system, "Segoe UI"' });
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(
        screen.queryByText('该字体缺少可用的基础字形（会显示为方块或符号），无法选用'),
      ).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('字形可用时不出现不可用提示', () => {
    stubLocalFonts(async () => INSTALLED_FONTS);
    vi.useFakeTimers();
    try {
      renderPicker({ value: 'PingFang SC' });
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(
        screen.queryByText('该字体缺少可用的基础字形（会显示为方块或符号），无法选用'),
      ).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('列表未加载前不对任何值下结论', () => {
    stubLocalFonts(async () => INSTALLED_FONTS);
    renderPicker({ value: '苹方' });
    expect(screen.queryByText('未在本机列表中找到该字体，可能使用后备字体')).toBeNull();
  });

  it('主题内嵌字体资源不会误报未在本机列表找到或缺字形提示', async () => {
    stubLocalFonts(async () => INSTALLED_FONTS);
    glyphProbe.usable = false;
    const hash = 'b'.repeat(64);
    const family = `CindyTheme_${hash}`;
    const resource: AppearanceFontResource = {
      family,
      hash,
      reference: 'asset:Reader',
      source: { themeId: 'theme', packageSha256: 'a'.repeat(64) },
    };

    renderPicker({ value: family, resource });
    expect(screen.getByRole('button', { name: '选择界面字体' }).textContent).toBe('Reader');

    openPicker();
    fireEvent.click(screen.getByRole('button', { name: '浏览本机字体' }));
    await screen.findByRole('option', { name: 'PingFang SC' });
    await waitFor(() =>
      expect(screen.queryByText('未在本机列表中找到该字体，可能使用后备字体')).toBeNull(),
    );
    expect(
      screen.queryByText('该字体缺少可用的基础字形（会显示为方块或符号），无法选用'),
    ).toBeNull();
  });
});
