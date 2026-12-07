import { describe, expect, it } from 'vitest';

import type { ProviderView } from '@cindy/model-providers';
import { providerAccountLabel, providerDisplayName, providerDisplayNameById } from '../providerDisplayName';

const t = (key: string) =>
  ({
    'newChat.modelSelector.accountPoolAlias': 'Account pool alias',
    'settings.providers.xd.title': 'Cindy AI',
    'settings.providers.anthropic.title': 'Anthropic',
  })[key] ?? key;

const catalog = [
  { id: 'my-proxy', name: '公司自建网关' },
] as unknown as ProviderView[];

describe('providerDisplayNameById', () => {
  it('labels the built-in Gemini image source without relabeling a Google API connection', () => {
    const translate = (key: string) => key === 'settings.providers.imagesOnly' ? 'Images only' : t(key);
    expect(providerDisplayName({ id: 'gemini', name: 'Google Gemini' }, translate)).toBe('Google Gemini · Images only');
    expect(providerDisplayName({ id: 'google-api', name: 'Google Gemini API' }, translate)).toBe('Google Gemini API');
  });
  it.each(['Cindy AI · 个人', 'Cindy AI · 心动', 'Cindy AI · Example Studio'])(
    'preserves the source computer name %s in selectors and usage history', (name) => {
      const provider = { id: 'xd', name } as ProviderView;
      expect(providerDisplayName(provider, t)).toBe(name);
      expect(providerDisplayNameById('xd', [provider], t)).toBe(name);
    },
  );
  it('keeps an older host generic instead of guessing its account identity', () => {
    expect(providerDisplayName({ id: 'xd', name: 'XD Gateway' }, t)).toBe('Cindy AI');
  });
  it('内置供应商用设置页标题，而不是裸 id', () => {
    expect(providerDisplayNameById('xd', [], t)).toBe('Cindy AI');
    expect(providerDisplayNameById('anthropic', catalog, t)).toBe('Anthropic');
  });

  it('自定义供应商回退目录里的展示名', () => {
    expect(providerDisplayNameById('my-proxy', catalog, t)).toBe('公司自建网关');
  });

  it('目录里查不到时才回退裸 id（用户删过该供应商 / 目录未加载）', () => {
    expect(providerDisplayNameById('gone', catalog, t)).toBe('gone');
  });
});

it('uses the renamed connection in both selector and history display', () => {
  const provider = { id: 'openai', name: 'Personal ChatGPT' } as ProviderView;
  expect(providerDisplayName(provider, t)).toBe('Personal ChatGPT');
  expect(providerDisplayNameById('openai', [provider], t)).toBe('Personal ChatGPT');
});

// #15547, unit: a historical alias and a selectable standalone provider have the same saved name.
it('distinguishes the saved pool alias from a standalone Claude provider', () => {
  const alias = { id: 'alias', name: 'Claude Max', subscriptionPoolAlias: true as const };
  expect(providerDisplayName(alias, t)).toBe('Claude Max · Account pool alias');
  expect(providerDisplayName({ id: 'standalone', name: alias.name }, t)).toBe('Claude Max');
});

// #15553, unit: the alias suffix must not hide an identity already in a generated name.
it.each([true, false])('deduplicates generated account names and preserves custom labels (alias=%s)', alias => {
  const identity = 'long-synthetic-account-for-display-tests@example.invalid';
  const full = `Anthropic · ${identity}`;
  const suffix = alias ? ' · Account pool alias' : '';
  for (const name of [full, full.slice(0, 50), full.slice(0, 50) + ' (2)', identity, 'Work']) {
    const label = providerDisplayName({ id: 'fixture', name, subscriptionPoolAlias: alias ? true : undefined }, t);
    expect(providerAccountLabel(label, identity, t)).toBe(name + suffix + (name === 'Work' ? ' · ' + identity : ''));
  }
});

// 测试价值
// - 生产入口与可观察结果：providerAccountLabel 遇到自动生成单账号名配另一账号邮箱时，
//   剥除旧邮箱返回 "品牌 · 当前邮箱"，避免模型选择器与明细出现两个邮箱并排。
// - Bug／规则依据：docs/product-rules/model-groups.md §3.5（2026-12-05 去重规则）。
// - 现有覆盖缺口：此前只测了「同名邮箱去重」，未测多账号池遗留旧邮箱配另一账号。
// - 最小失败输入：label="OpenAI · sub1@huang.co", identity="dashhuang@gmail.com"。
// - tier：unit（纯函数单测）。
it('replaces stale auto-generated email suffixes instead of concatenating two emails', () => {
  expect(providerAccountLabel('OpenAI · sub1@huang.co', 'dashhuang@gmail.com', t))
    .toBe('OpenAI · dashhuang@gmail.com');
  expect(providerAccountLabel('OpenAI · sub1@huang.co · Account pool alias', 'dashhuang@gmail.com', t))
    .toBe('OpenAI · Account pool alias · dashhuang@gmail.com');
  expect(providerAccountLabel('My Gateway · EU', 'dashhuang@gmail.com', t))
    .toBe('My Gateway · EU · dashhuang@gmail.com');
});
