import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const osMock = vi.hoisted(() => ({ homedir: '' }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    default: { ...actual, homedir: () => osMock.homedir },
    homedir: () => osMock.homedir,
  };
});

vi.mock('../../../main/logger.js', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  }),
}));

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadLocalThemesSync, resetLocalThemesMigrationForTest } from '../../../main/local-themes/loader';
import { resetOmarchyThemeForTest } from '../../../main/local-themes/omarchy';
import '../colors';
import { colorRegistry } from '../color-registry';
import { tryGetFamily } from '../families';
import { exportThemeColors } from '../theme-service';
import type { LocalThemesResult } from '../../../shared/local-themes';
import { bootstrapLocalThemesSync, getLocalThemes, onLocalThemesChange } from '../local-themes';
import type { Theme } from '../types';

const FIXTURE_DIR = fileURLToPath(new URL('./fixtures/local-themes/', import.meta.url));

const FIXTURE_FILES = [
  'legacy-placeholder.json',
  'unknown-colors.json',
  'unknown-toplevel.json',
  'external-import-missing-switch.json',
] as const;

let pushLocalThemes: (payload: LocalThemesResult) => void = () => {};

function loadViaProductionPipeline(): Map<string, Theme> {
  const payload = loadLocalThemesSync();
  expect(payload.success).toBe(true);
  vi.stubGlobal('window', {
    electronAPI: {
      localThemes: {
        listSync: () => payload,
        onChanged: (cb: (next: LocalThemesResult) => void) => {
          pushLocalThemes = cb;
          return () => {};
        },
      },
    },
  });
  bootstrapLocalThemesSync();
  return new Map(getLocalThemes().map((theme) => [theme.id, theme]));
}

describe('DS-2b · 用户主题生产组合不变量（loader → mapWireTheme → normalize）', () => {
  beforeEach(() => {
    osMock.homedir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ds2b-pipeline-home-')));
    resetLocalThemesMigrationForTest();
    const dir = path.join(osMock.homedir, '.cindy', 'themes');
    fs.mkdirSync(dir, { recursive: true });
    for (const name of FIXTURE_FILES) {
      fs.copyFileSync(path.join(FIXTURE_DIR, name), path.join(dir, name));
    }
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    fs.rmSync(osMock.homedir, { recursive: true, force: true });
  });

  it('updates the splash URL on package replacement and ignores untrusted loose artwork paths', () => {
    loadViaProductionPipeline();
    const update = (packageSha256?: string) => {
      const file = '/themes/' + packageSha256 + '/splash image.png';
      pushLocalThemes({
        success: true, diagnostics: [],
        themes: [{
          id: 'splash-local', name: 'Splash', type: 'dark', colors: {}, packageSha256,
          brand: { splashArtwork: file },
        }],
      });
      return getLocalThemes()[0].brand?.splashArtwork?.src;
    };
    expect(update('first')).toBe('xdt-file://local/?path=%2Fthemes%2Ffirst%2Fsplash%20image.png');
    expect(update('next')).toBe('xdt-file://local/?path=%2Fthemes%2Fnext%2Fsplash%20image.png');
    expect(update()).toBeUndefined();
  });

  it('真实加载 + renderer 装载后，4 个 fixture 全部到位且 id 已带 -local 后缀', () => {
    const themes = loadViaProductionPipeline();
    expect([...themes.keys()].sort()).toEqual([
      'ds2b-external-import-local',
      'ds2b-legacy-placeholder-local',
      'ds2b-unknown-colors-local',
      'ds2b-unknown-toplevel-local',
    ]);
  });

  it('loader 输出的 wire colors 仍带旧 per-surface key；归一化只发生在 renderer 装载后', () => {
    const payload = loadLocalThemesSync();
    expect(payload.success).toBe(true);
    if (!payload.success) return;
    const wire = payload.themes.find((entry) => entry.id === 'ds2b-legacy-placeholder-local');
    expect(wire?.colors['settings-input-placeholder']).toBe('#c4c4c4');
    expect(wire?.colors['chat-input-placeholder']).toBe('var(--text-tertiary)');

    const themes = loadViaProductionPipeline();
    const loaded = themes.get('ds2b-legacy-placeholder-local');
    expect(loaded?.colors['text-placeholder']).toBe('#c4c4c4');
    expect(loaded?.colors['settings-input-placeholder']).toBeUndefined();
    expect(loaded?.colors['chat-input-placeholder']).toBeUndefined();
    expect(loaded?.colors['ask-input-placeholder']).toBeUndefined();
    expect(loaded?.colors['plan-action-fb-placeholder']).toBeUndefined();
  });

  it('colors 内未知键与 family 沿生产链路透传到 Theme', () => {
    const themes = loadViaProductionPipeline();
    const loaded = themes.get('ds2b-unknown-colors-local');
    expect(loaded?.colors['my-plugin-accent']).toBe('#112233');
    expect(loaded?.colors['future-slot-xyz']).toBe('var(--text-secondary)');
    expect(loaded?.family).toBe('ds2b-fake-family');
  });

  it('外部导入缺 Switch token 的主题经生产链路装载后补齐为可解析 hex', () => {
    const themes = loadViaProductionPipeline();
    const loaded = themes.get('ds2b-external-import-local');
    expect(loaded?.colors['switch-track-off']).toMatch(/^#[0-9a-f]{6}$/);
    expect(loaded?.colors['switch-thumb-off']).toMatch(/^#[0-9a-f]{6}$/);
    expect(loaded?.family).toBe('ds2b-import-family');
  });

  it('顶层未知字段在生产链路中仍按当前行为丢弃（已登记缺口）', () => {
    const themes = loadViaProductionPipeline();
    const loaded = themes.get('ds2b-unknown-toplevel-local');
    expect(loaded).toBeDefined();
    expect(loaded).not.toHaveProperty('author');
    expect(loaded?.colors.surface).toBe('#ffffff');
  });

  it('缺 family 的老文件走完生产链路后仍是可用的单家族主题', () => {
    const themes = loadViaProductionPipeline();
    const loaded = themes.get('ds2b-legacy-placeholder-local');
    expect(loaded?.family).toBeUndefined();
    expect(loaded?.name).toBe('DS2b Legacy Placeholder');
    expect(loaded?.type).toBe('light');
  });
});

describe('主题只接受正常的颜色值', () => {
  beforeEach(() => {
    osMock.homedir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'theme-values-home-')));
    resetLocalThemesMigrationForTest();
    fs.mkdirSync(path.join(osMock.homedir, '.cindy', 'themes'), { recursive: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    fs.rmSync(osMock.homedir, { recursive: true, force: true });
  });

  it.each(['light', 'dark'] as const)('%s 主题里不正常的值改用默认颜色，其余颜色和主题照常可用', (type) => {
    const ids = colorRegistry.getColors().map(({ id }) => id);
    const file = path.join(osMock.homedir, '.cindy', 'themes', 'mist.json');
    fs.writeFileSync(file, JSON.stringify({
      id: 'mist', name: 'Mist', type,
      colors: { ...Object.fromEntries(ids.map(id => [id, '#fff;'])), surface: '#123456', 'x;': '#fff', 'my-token': '#fff' },
    }));
    const theme = loadViaProductionPipeline().get('mist-local')!;
    const exported = exportThemeColors(theme);
    const defaults = exportThemeColors({ id: 'plain', name: 'Plain', type, colors: {} });
    expect(exported).toEqual({ ...defaults, surface: '#123456' });
    expect(loadLocalThemesSync().diagnostics).toEqual([
      { file: 'mist.json', error: expect.stringContaining(`Ignored ${ids.length - 1} unsupported color value(s)`) },
    ]);
  });
});

describe('Omarchy 主题经生产链路成为 omarchy 家族', () => {
  const OMARCHY_LIGHT = JSON.stringify({
    name: 'Omarchy',
    type: 'light',
    colors: {
      'editor.background': '#faf4ed',
      'editor.foreground': '#575279',
      'button.background': '#286983',
    },
  });

  const currentDir = () => path.join(osMock.homedir, '.local', 'state', 'omarchy', 'current');

  function writeOmarchyTheme(content: string): void {
    fs.mkdirSync(path.join(currentDir(), 'theme'), { recursive: true });
    fs.writeFileSync(path.join(currentDir(), 'theme', 'vscode-theme.json'), content);
    fs.writeFileSync(path.join(currentDir(), 'theme.name'), 'rose-pine\n');
  }

  beforeEach(() => {
    osMock.homedir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'omarchy-pipeline-home-')));
    resetLocalThemesMigrationForTest();
    resetOmarchyThemeForTest();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    fs.rmSync(osMock.homedir, { recursive: true, force: true });
  });

  it('当前 Omarchy 主题按其明暗成为无本地后缀的家族', () => {
    writeOmarchyTheme(OMARCHY_LIGHT);
    loadViaProductionPipeline();
    const family = tryGetFamily('omarchy');
    expect(family?.name).toBe('Omarchy');
    expect(family?.dark).toBeNull();
    expect(family?.light?.colors.surface).toBe('#faf4ed');
  });

  it('无法转换的 Omarchy 文件不进列表并留下诊断', () => {
    writeOmarchyTheme('{"name":"Omarchy"}');
    const payload = loadLocalThemesSync();
    expect(payload.success && payload.themes).toEqual([]);
    expect(payload.diagnostics.map((entry) => entry.file)).toEqual(['vscode-theme.json']);
  });

  it('换主题间隙读不到文件时保留上一个主题并记诊断', () => {
    writeOmarchyTheme(OMARCHY_LIGHT);
    loadLocalThemesSync();
    fs.rmSync(path.join(currentDir(), 'theme'), { recursive: true });
    const payload = loadLocalThemesSync();
    expect(payload.success && payload.themes.map((theme) => theme.id)).toEqual(['omarchy']);
    expect(payload.diagnostics).toEqual([{ file: 'vscode-theme.json', error: 'ENOENT' }]);
  });

  const cannotDenyAccess = process.platform === 'win32' || process.getuid?.() === 0;
  it.skipIf(cannotDenyAccess)('标记检查非 ENOENT 失败时记诊断而非当作未安装', () => {
    writeOmarchyTheme(OMARCHY_LIGHT);
    fs.chmodSync(currentDir(), 0o000);
    try {
      const payload = loadLocalThemesSync();
      expect(payload.diagnostics).toEqual([{ file: 'vscode-theme.json', error: 'EACCES' }]);
    } finally {
      fs.chmodSync(currentDir(), 0o755);
    }
  });

  it('Omarchy 换主题推送后窗口内主题随之更新', () => {
    writeOmarchyTheme(OMARCHY_LIGHT);
    loadViaProductionPipeline();
    const onChange = vi.fn();
    const unsubscribe = onLocalThemesChange(onChange);
    writeOmarchyTheme(JSON.stringify({
      name: 'Omarchy',
      type: 'dark',
      colors: { 'editor.background': '#142620', 'editor.foreground': '#dfede5' },
    }));
    pushLocalThemes(loadLocalThemesSync());
    unsubscribe();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(tryGetFamily('omarchy')?.dark?.colors.surface).toBe('#142620');
  });
});
