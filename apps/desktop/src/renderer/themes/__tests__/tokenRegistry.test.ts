import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { defaultDark } from '../builtin/default-dark';
import { defaultLight } from '../builtin/default-light';
import { colorRegistry } from '../color-registry';
import '../colors';
import { exportThemeColors } from '../theme-service';

const FORMER_GHOST_TOKENS = [
  'panel-bg',
  'board',
  'text-danger',
  'danger-bg-soft',
  'status-info',
  'status-success',
] as const;
const PROCESS_ICON_TOKENS = [
  'process-agent-task-icon',
  'process-agent-service-icon',
  'process-main-icon',
  'process-renderer-icon',
  'process-gpu-icon',
  'process-utility-icon',
] as const;

describe('主题注册表 · 历史幽灵 token 补注册(D1 地基修复)', () => {
  it.each(FORMER_GHOST_TOKENS)(
    '"%s" 已注册且 light/dark 默认值均非 null(不再是读不到值的幽灵)',
    (id) => {
      expect(colorRegistry.resolveDefault(id, 'light')).not.toBeNull();
      expect(colorRegistry.resolveDefault(id, 'dark')).not.toBeNull();
    },
  );

  it('panel-bg alias 到 --surface(与 ghostPanelTheme 沙箱 body fallback 兜底同源)', () => {
    expect(colorRegistry.resolveDefault('panel-bg', 'light')).toBe('var(--surface)');
    expect(colorRegistry.resolveDefault('panel-bg', 'dark')).toBe('var(--surface)');
  });

  it('Bot 状态语义 alias 落在既有语义槽上(非默认主题 override 能自动流下来)', () => {
    for (const base of ['light', 'dark'] as const) {
      expect(colorRegistry.resolveDefault('text-danger', base)).toBe('var(--error-fg)');
      expect(colorRegistry.resolveDefault('danger-bg-soft', base)).toBe('var(--error-bg)');
      expect(colorRegistry.resolveDefault('status-info', base)).toBe('var(--info-700)');
    }
  });

  it('status-success 双模式取不同值 — Light 压深到正文可读档,不照搬状态点绿', () => {
    expect(colorRegistry.resolveDefault('status-success', 'light')).toBe('#177C3C');
    expect(colorRegistry.resolveDefault('status-success', 'dark')).toBe('#2AAE5B');
  });

  it('board alias 到 --border-default', () => {
    expect(colorRegistry.resolveDefault('board', 'light')).toBe('var(--border-default)');
    expect(colorRegistry.resolveDefault('board', 'dark')).toBe('var(--border-default)');
  });

  it('exportThemeColors 输出含 panel-bg / board(未注册 key 会被静默丢弃的反向佐证)', () => {
    const light = exportThemeColors(defaultLight);
    const dark = exportThemeColors(defaultDark);
    expect(light['panel-bg']).toBe('var(--surface)');
    expect(dark['panel-bg']).toBe('var(--surface)');
    expect(light['board']).toBe('var(--border-default)');
    expect(dark['board']).toBe('var(--border-default)');
  });
});

describe('主题注册表 · 资源用量进程图标', () => {
  it.each(PROCESS_ICON_TOKENS)('"%s" 有 Light / Dark 双模式颜色', (id) => {
    expect(colorRegistry.resolveDefault(id, 'light')).not.toBeNull();
    expect(colorRegistry.resolveDefault(id, 'dark')).not.toBeNull();
  });
});

describe('主题注册表 · Plan 操作卡文字语义', () => {
  it.each(['plan-action-approve-text', 'plan-action-fb-text'])(
    '"%s" 使用卡片强调正文而非反相按钮文字',
    (id) => {
      expect(colorRegistry.resolveDefault(id, 'light')).toBe('var(--text-primary-emphasis)');
      expect(colorRegistry.resolveDefault(id, 'dark')).toBe('var(--text-primary-emphasis)');
    },
  );
});

describe('主题注册表 · Ask/Plan badge 文字语义', () => {
  it.each(['ask-badge-text', 'plan-bubble-badge-text'])(
    '"%s" 使用主文字而非 on-dark 前景(防 light 白字压浅底回潮)',
    (id) => {
      expect(colorRegistry.resolveDefault(id, 'light')).toBe('var(--text-primary)');
      expect(colorRegistry.resolveDefault(id, 'dark')).toBe('var(--text-primary)');
    },
  );
});

describe('主题注册表 · 引擎徽标标识色', () => {
  const ENGINE_BADGE_TOKENS = {
    'engine-badge-cc': '#d97757',
    'engine-badge-codex': '#7a9dff',
    'engine-badge-pi': '#a78bfa',
  } as const;

  it.each(Object.entries(ENGINE_BADGE_TOKENS))(
    '"%s" 注册为 light / dark 同值的跨主题固定功能色',
    (id, hex) => {
      expect(colorRegistry.resolveDefault(id, 'light')).toBe(hex);
      expect(colorRegistry.resolveDefault(id, 'dark')).toBe(hex);
    },
  );


});
