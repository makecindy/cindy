import { describe, expect, it } from 'vitest';

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import type { CindyRegion } from '@cindy/maker-shared/brand-identity';

import { CINDY_REGION_CODE, shouldLabelRegion } from '../../shared/regionCode';
import en from '../i18n/locales/en/common.json';
import ja from '../i18n/locales/ja/common.json';
import ko from '../i18n/locales/ko/common.json';
import zhCN from '../i18n/locales/zh-CN/common.json';
import zhTW from '../i18n/locales/zh-TW/common.json';

type Bundle = Record<string, unknown>;

const LOCALES: Record<string, Bundle> = {
  'zh-CN': zhCN as Bundle,
  'zh-TW': zhTW as Bundle,
  en: en as Bundle,
  ja: ja as Bundle,
  ko: ko as Bundle,
};

function regionCodeKeyFor(region: string): string {
  return `regionCode${region.charAt(0).toUpperCase()}${region.slice(1)}`;
}

const CONSUMERS: ReadonlyArray<{
  label: string;
  prefix: string;
  pick: (b: Bundle) => Bundle;
  keyFor?: (region: string) => string;
}> = [
  {
    label: 'issue 提交确认卡片',
    prefix: 'issueAgent.confirm',
    pick: (b) => (b.issueAgent as { confirm: Bundle }).confirm,
  },
  {
    label: '侧栏用户卡片版本行',
    prefix: 'sidebar.user',
    pick: (b) => (b.sidebar as { user: Bundle }).user,
  },
  {
    label: '登录页标题旁区域徽标',
    prefix: 'login.regionPill',
    pick: (b) => (b.login as { regionPill: Bundle }).regionPill,
    keyFor: (region) => region,
  },
];

function keyOf(consumer: (typeof CONSUMERS)[number], region: string): string {
  return (consumer.keyFor ?? regionCodeKeyFor)(region);
}

const SOURCE_CONSUMERS: ReadonlyArray<{
  label: string;
  file: string;
  keyPathFor: (region: string) => string;
}> = [
  {
    label: '登录页标题旁区域徽标',
    file: 'components/login/LoginPage.tsx',
    keyPathFor: (region) => `login.regionPill.${region}`,
  },
  {
    label: '侧栏用户卡片版本行',
    file: 'components/sidebar/UserInfoSection.tsx',
    keyPathFor: (region) => `sidebar.user.${regionCodeKeyFor(region)}`,
  },
  {
    label: 'issue 提交确认卡片',
    file: 'features/cc-agent/IssueConfirmCard.tsx',
    keyPathFor: (region) => `issueAgent.confirm.${regionCodeKeyFor(region)}`,
  },
];

function readConsumerSource(file: string): string {
  return readFileSync(resolve(__dirname, '..', file), 'utf8');
}

describe('区域代号:界面 i18n 与常量一致', () => {
  it('有代号的区域: 每条链路的多语 i18n 值逐字等于常量,且不被翻译', () => {
    const labeled = Object.entries(CINDY_REGION_CODE).filter(([, code]) => code !== null);
    expect(labeled.length).toBeGreaterThan(0);
    expect(CONSUMERS.length).toBeGreaterThan(0);
    for (const [region, code] of labeled) {
      for (const consumer of CONSUMERS) {
        for (const [locale, bundle] of Object.entries(LOCALES)) {
          const key = keyOf(consumer, region);
          expect(
            consumer.pick(bundle)[key],
            `${locale} 的 ${consumer.prefix}.${key}(${consumer.label})应为 ${code}(区域代号多语同文、不翻译)`,
          ).toBe(code);
        }
      }
    }
  });

  it('不标注的区域: 各链路所有语言都不得存在对应 key,避免出现「能显示但契约不写」的半套实现', () => {
    const unlabeled = Object.entries(CINDY_REGION_CODE).filter(([, code]) => code === null);
    expect(unlabeled.length).toBeGreaterThan(0);
    for (const [region] of unlabeled) {
      for (const consumer of CONSUMERS) {
        for (const [locale, bundle] of Object.entries(LOCALES)) {
          const key = keyOf(consumer, region);
          expect(
            consumer.pick(bundle)[key],
            `${locale} 不应有 ${consumer.prefix}.${key}——${region} 按产品规则不标注(DESIGN.md §16.3)`,
          ).toBeUndefined();
        }
      }
    }
  });

  it('global 不标是硬规则(DESIGN.md §16.3 不得回退),缺失 region 同样不标', () => {
    expect(CINDY_REGION_CODE.global).toBeNull();
    expect(shouldLabelRegion('global')).toBe(false);
    expect(shouldLabelRegion(undefined)).toBe(false);
    expect(shouldLabelRegion('cn')).toBe(true);
    expect(shouldLabelRegion('dev')).toBe(true);
  });

  it('每个消费点组件都真的引用了各自的 key —— 只补 bundle 不补组件分支要能被发现', () => {
    const labeled = Object.keys(CINDY_REGION_CODE).filter(
      (region) => CINDY_REGION_CODE[region as CindyRegion] !== null,
    );
    expect(labeled.length).toBeGreaterThan(0);
    expect(SOURCE_CONSUMERS.length).toBeGreaterThan(0);
    for (const consumer of SOURCE_CONSUMERS) {
      const source = readConsumerSource(consumer.file);
      for (const region of labeled) {
        const keyPath = consumer.keyPathFor(region);
        expect(
          source.includes(`'${keyPath}'`),
          `${consumer.file}(${consumer.label})应引用 '${keyPath}'——${region} 有代号却没在组件里落地,界面会拿不到文案`,
        ).toBe(true);
      }
    }
  });

  it('不标注的区域不得在任何消费点组件里出现 key 引用', () => {
    const unlabeled = Object.keys(CINDY_REGION_CODE).filter(
      (region) => CINDY_REGION_CODE[region as CindyRegion] === null,
    );
    expect(unlabeled.length).toBeGreaterThan(0);
    for (const consumer of SOURCE_CONSUMERS) {
      const source = readConsumerSource(consumer.file);
      for (const region of unlabeled) {
        const keyPath = consumer.keyPathFor(region);
        expect(
          source.includes(`'${keyPath}'`),
          `${consumer.file}(${consumer.label})不应引用 '${keyPath}'——${region} 按产品规则不标注(DESIGN.md §16.3)`,
        ).toBe(false);
      }
    }
  });

  it('未知 region 按不标处理 —— 表里取不到值时不得落进「有代号」分支', () => {
    for (const bogus of ['xx', 'GLOBAL', 'Cn', '', 'production']) {
      expect(
        shouldLabelRegion(bogus as CindyRegion),
        `未知 region ${JSON.stringify(bogus)} 必须 fail-closed 到不标注`,
      ).toBe(false);
    }
  });
});
