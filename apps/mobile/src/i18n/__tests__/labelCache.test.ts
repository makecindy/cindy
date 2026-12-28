import { afterEach, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';

const translate = vi.spyOn(i18n.services.interpolator, 'interpolate');

afterEach(async () => {
  await i18n.changeLanguage('zh-CN');
  translate.mockClear();
});

function lookups(work: () => void): number {
  translate.mockClear();
  work();
  return translate.mock.calls.length;
}

it.each([
  ['i18n.t', () => i18n.t],
  ['a component translator', () => i18n.getFixedT(null, 'common')],
] as const)('looks a label up once across redraws (%s)', async (_name, translator) => {
  await i18n.changeLanguage('zh-CN');
  const label = (count: number) => translator()('devices.presentation.home.waitingCount', { count });
  let first = '';
  expect(lookups(() => { first = label(3); })).toBeGreaterThan(0);
  expect(lookups(() => { for (let i = 0; i < 50; i++) expect(label(3)).toBe(first); })).toBe(0);
  expect(label(4)).toContain('4');
  expect(label(3)).toBe(first);
});

it('switches every cached label with the language', async () => {
  await i18n.changeLanguage('zh-CN');
  const chinese = i18n.t('devices.presentation.home.allDevices');
  await i18n.changeLanguage('en');
  const english = i18n.t('devices.presentation.home.allDevices');
  expect(english).not.toBe(chinese);
  expect(i18n.getFixedT('zh-CN')('devices.presentation.home.allDevices')).toBe(chinese);
  expect(i18n.t('devices.presentation.home.allDevices', { lng: 'zh-CN' })).toBe(chinese);
  await i18n.changeLanguage('zh-CN');
  expect(i18n.t('devices.presentation.home.allDevices')).toBe(chinese);
});

it('uses labels added after a miss', () => {
  const key = 'labelCacheTest.added';
  expect(i18n.t(key, { defaultValue: 'before' })).toBe('before');
  i18n.addResource('zh-CN', 'common', key, 'after');
  expect(i18n.t(key, { defaultValue: 'before' })).toBe('after');
});

it('keeps values that could look alike apart', () => {
  i18n.addResource('zh-CN', 'common', 'labelCacheTest.pair', '{{a}}|{{b}}');
  const t = i18n.getFixedT(null, 'common') as (key: string, options?: Record<string, unknown>) => string;
  const pair = (a: unknown, b: unknown) => t('labelCacheTest.pair', { a, b });
  expect(pair('1', 1)).toBe('1|1');
  expect(pair('x\u0000b\u0000s1:y', 'z')).toBe('x\u0000b\u0000s1:y|z');
  expect(pair('x', 'y\u0000b\u0000s1:z')).toBe('x|y\u0000b\u0000s1:z');
  expect(t('labelCacheTest.pair')).not.toBe(pair('1', 1));
});

it('leaves object results uncached and unshared', () => {
  const read = () => i18n.t('devices.presentation.home', { returnObjects: true }) as unknown as Record<string, string>;
  const first = read();
  expect(typeof first).toBe('object');
  expect(read()).not.toBe(first);
});
