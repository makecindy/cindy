// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { FileTreeIgnoredDirsToggle } from '../FileTreeIgnoredDirsToggle';
import { _resetFileBrowserPreferenceForTests } from '@/hooks/useFileBrowserPreference';

const KEY = 'fileBrowser.showIgnoredDirs';
const SHOW_LABEL = 'ccAgent.workdirBrowse.treeAction.showIgnoredDirs';
const HIDE_LABEL = 'ccAgent.workdirBrowse.treeAction.hideIgnoredDirs';
const UNSUPPORTED_LABEL = 'ccAgent.workdirBrowse.treeAction.showIgnoredDirsUnsupported';

function button(): HTMLElement {
  return screen.getByRole('button', { name: SHOW_LABEL });
}

describe('FileTreeIgnoredDirsToggle', () => {
  beforeEach(() => {
    localStorage.clear();
    _resetFileBrowserPreferenceForTests();
  });

  afterEach(() => cleanup());

  it('默认关:aria-pressed=false,label 是「显示被忽略的目录」', () => {
    render(<FileTreeIgnoredDirsToggle />);
    expect(button().getAttribute('aria-pressed')).toBe('false');
    expect(button().getAttribute('aria-label')).toBe(SHOW_LABEL);
  });

  it('点击打开:写 override、翻成 pressed、label 换成「隐藏」', () => {
    render(<FileTreeIgnoredDirsToggle />);
    fireEvent.click(button());

    expect(localStorage.getItem(KEY)).toBe('true');
    const pressed = screen.getByRole('button', { name: HIDE_LABEL });
    expect(pressed.getAttribute('aria-pressed')).toBe('true');
  });

  it('再点一次回到默认:清除 override(不写默认值快照)', () => {
    localStorage.setItem(KEY, 'true');
    render(<FileTreeIgnoredDirsToggle />);
    fireEvent.click(screen.getByRole('button', { name: HIDE_LABEL }));

    expect(localStorage.getItem(KEY)).toBeNull();
    expect(button().getAttribute('aria-pressed')).toBe('false');
  });

  it('按下态有持久底色;未按下只有 hover 底色', () => {
    const { unmount } = render(<FileTreeIgnoredDirsToggle />);
    expect(button().className).toContain('hover:bg-sidebar-item-active');
    expect(button().className).not.toMatch(/(?:^|\s)bg-sidebar-item-active/);
    unmount();

    localStorage.setItem(KEY, 'true');
    _resetFileBrowserPreferenceForTests();
    render(<FileTreeIgnoredDirsToggle />);
    expect(screen.getByRole('button', { name: HIDE_LABEL }).className).toMatch(
      /(?:^|\s)bg-sidebar-item-active/,
    );
  });

  describe('unsupported', () => {
    it('压不下去:aria-disabled + pressed=false + 原因文案,点击不改偏好', () => {
      render(<FileTreeIgnoredDirsToggle unsupported />);
      const el = screen.getByRole('button', { name: UNSUPPORTED_LABEL });

      expect(el.getAttribute('aria-disabled')).toBe('true');
      expect(el.getAttribute('aria-pressed')).toBe('false');
      expect(el.className).toContain('cursor-not-allowed');

      fireEvent.click(el);
      expect(localStorage.getItem(KEY)).toBeNull();
    });

    it('偏好已开启也按「关」展示(这个视图确实不会显示被忽略目录)', () => {
      localStorage.setItem(KEY, 'true');
      _resetFileBrowserPreferenceForTests();
      render(<FileTreeIgnoredDirsToggle unsupported />);

      const el = screen.getByRole('button', { name: UNSUPPORTED_LABEL });
      expect(el.getAttribute('aria-pressed')).toBe('false');
      expect(localStorage.getItem(KEY)).toBe('true');
    });
  });
});

describe('FileTreeIgnoredDirsToggle 接线', () => {
  const hosts = [
    ['RSB 文件浏览器', ['features', 'right-sidebar', 'plugins', 'file-browser', 'FileBrowserBody.tsx']],
    ['doc 模式侧栏', ['features', 'cc-agent', 'workdir-browse', 'WorkdirBrowseSidebar.tsx']],
  ] as const;
  const sharedActions = [
    'features',
    'cc-agent',
    'workdir-browse',
    'FileTreeHeaderActions.tsx',
  ] as const;

  function readSource(segments: readonly string[]): string {
    return readFileSync(resolve(__dirname, '..', '..', '..', '..', ...segments), 'utf8');
  }

  it.each(hosts)('%s 的标题行挂着共享动作组', (_name, segments) => {
    expect(readSource(segments)).toContain('<FileTreeHeaderActions');
  });

  it('共享动作组里开关紧跟搜索按钮、先于收起按钮', () => {
    const source = readSource(sharedActions);
    const toggleAt = source.indexOf('<FileTreeIgnoredDirsToggle');
    const searchAt = source.indexOf("'ccAgent.workdirBrowse.searchPanel.searchFiles'");
    const collapseAt = source.indexOf("'ccAgent.workdirBrowse.treeAction.collapseAll'");

    expect(toggleAt).toBeGreaterThan(-1);
    expect(searchAt).toBeGreaterThan(-1);
    expect(collapseAt).toBeGreaterThan(-1);
    expect(toggleAt).toBeGreaterThan(searchAt);
    expect(toggleAt).toBeLessThan(collapseAt);
  });

  it('共享动作组的图标钮全部走共享类名常量', () => {
    expect(readSource(sharedActions)).toContain('FILE_TREE_HEADER_ICON_BUTTON_CLASS');
  });

  it.each(hosts)('%s 不再自己写标题行图标钮', (_name, segments) => {
    expect(readSource(segments)).not.toMatch(
      /className="flex size-5 items-center justify-center rounded-/,
    );
  });

  it('共享动作组的图标钮都带本地化 aria-label', () => {
    const source = readSource(sharedActions);
    const buttons = source
      .split('<button')
      .slice(1)
      .filter((block) => block.includes('FILE_TREE_HEADER_ICON_BUTTON_CLASS'));

    expect(buttons.length).toBeGreaterThan(0);
    for (const block of buttons) {
      expect(block.slice(0, block.indexOf('className'))).toContain('aria-label');
    }
  });
});
