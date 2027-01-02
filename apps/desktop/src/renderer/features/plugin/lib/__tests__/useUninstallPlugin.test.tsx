// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfirmOptions } from '@/components/ui/confirm-dialog-provider';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { InstalledGhost } from '../../../../../shared/ghost';
import { SUPPORTED_LOCALES, type SupportedLocale } from '../../../../../shared/locale';
import { useUninstallPlugin } from '../useUninstallPlugin';

const LOCALES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../i18n/locales');

function loadLocaleBundle(locale: SupportedLocale): Record<string, unknown> {
  const filePath = path.join(LOCALES_DIR, locale, 'common.json');
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
}

const LOCALE_BUNDLES: Readonly<Record<SupportedLocale, Record<string, unknown>>> = Object.fromEntries(
  SUPPORTED_LOCALES.map((locale) => [locale, loadLocaleBundle(locale)]),
) as Record<SupportedLocale, Record<string, unknown>>;

const { confirmMock, activeLocale } = vi.hoisted(() => ({
  confirmMock: vi.fn<(options: ConfirmOptions) => Promise<boolean>>(async () => false),
  activeLocale: { current: 'zh-CN' as SupportedLocale },
}));

function lookupKey(bundle: Record<string, unknown>, key: string): string {
  let cursor: unknown = bundle;
  for (const part of key.split('.')) {
    if (typeof cursor !== 'object' || cursor === null) return key;
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return typeof cursor === 'string' ? cursor : key;
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) => {
      let text = lookupKey(LOCALE_BUNDLES[activeLocale.current], key);
      if (params) {
        for (const [paramKey, value] of Object.entries(params)) {
          text = text.replaceAll(`{{${paramKey}}}`, value);
        }
      }
      return text;
    },
  }),
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: confirmMock }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

vi.mock('../../PluginQuickReview', () => ({
  PluginQuickReview: () => null,
}));

const SAMPLE_GHOST: InstalledGhost = {
  manifest: {
    schemaVersion: 3,
    id: 'weather',
    name: 'Weather',
    version: '1.2.3',
    kind: 'chip',
    entry: 'main.js',
  },
  dir: '/plugins/_ns/_root/weather',
  namespace: null,
  instanceKey: '_root__weather',
  enabled: true,
  approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
};

beforeEach(() => {
  confirmMock.mockReset();
  confirmMock.mockResolvedValue(false);
  setDataOwnerGeneration('owner-1', 1);
  activeLocale.current = 'zh-CN';
});

describe('useUninstallPlugin confirmation copy', () => {
  it('warns in zh-CN that settings, sign-in info and saved files are permanently deleted while Library is kept', async () => {
    activeLocale.current = 'zh-CN';
    const { result } = renderHook(() => useUninstallPlugin());
    await act(async () => {
      await result.current(SAMPLE_GHOST, 'Weather');
    });
    expect(confirmMock).toHaveBeenCalledOnce();
    const options = confirmMock.mock.calls[0]?.[0];
    expect(options?.confirmVariant).toBe('destructive');
    expect(options?.description).toBeDefined();
    const desc = options?.description ?? '';
    expect(desc).toContain('永久删除');
    expect(desc).toContain('设置');
    expect(desc).toContain('登录信息');
    expect(desc).toContain('文件');
    expect(desc).toMatch(/无法撤销|不可撤销|不能撤销/);
    expect(desc).toContain('作品库');
    expect(desc).toContain('重新安装');
    expect(desc).toContain('重新设置');
    expect(desc).not.toContain('原位复活');
  });

  it('warns in en that settings, sign-in info and saved files are permanently deleted while Library is kept', async () => {
    activeLocale.current = 'en';
    const { result } = renderHook(() => useUninstallPlugin());
    await act(async () => {
      await result.current(SAMPLE_GHOST, 'Weather');
    });
    expect(confirmMock).toHaveBeenCalledOnce();
    const desc = confirmMock.mock.calls[0]?.[0]?.description ?? '';
    expect(desc).toMatch(/permanently deleted/i);
    expect(desc).toMatch(/settings/i);
    expect(desc).toMatch(/sign-in/i);
    expect(desc).toMatch(/files/i);
    expect(desc).toMatch(/cannot be undone/i);
    expect(desc).toContain('Library');
    expect(desc).toMatch(/set it up and sign in again/i);
    expect(desc).not.toContain('restored if you install it again');
  });

  it('keeps settings.ghosts.uninstallConfirm.description populated across all desktop locales', () => {
    for (const locale of SUPPORTED_LOCALES) {
      const desc = lookupKey(LOCALE_BUNDLES[locale], 'settings.ghosts.uninstallConfirm.description');
      expect(desc, locale).not.toBe('settings.ghosts.uninstallConfirm.description');
      expect(desc.trim().length, locale).toBeGreaterThan(20);
    }
  });
});
