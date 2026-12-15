import { describe, expect, it } from 'vitest';

import { FEISHU_PLUGIN_IDS, resolveFeishuPluginId } from '../feishuPlugin.js';

const other = { id: 'cindy-github', enabled: true };

describe('resolveFeishuPluginId', () => {
  it('keeps the internal plugin when it is the only Feishu plugin installed', () => {
    expect(resolveFeishuPluginId([other, { id: 'xd-feishu', enabled: true }])).toBe('xd-feishu');
    expect(resolveFeishuPluginId([{ id: 'xd-feishu', enabled: false }])).toBe('xd-feishu');
  });

  it('uses the public plugin when it is the only Feishu plugin installed', () => {
    expect(resolveFeishuPluginId([other, { id: 'feishu', enabled: true }])).toBe('feishu');
    expect(resolveFeishuPluginId([{ id: 'feishu', enabled: false }])).toBe('feishu');
    expect(resolveFeishuPluginId([{ id: 'feishu' }])).toBe('feishu');
  });

  it('prefers the public plugin when both are installed, in either listing order', () => {
    const both = [{ id: 'xd-feishu', enabled: true }, { id: 'feishu', enabled: true }];
    expect(resolveFeishuPluginId(both)).toBe('feishu');
    expect(resolveFeishuPluginId([...both].reverse())).toBe('feishu');
    expect(resolveFeishuPluginId(both.map((plugin) => ({ ...plugin, enabled: false })))).toBe('feishu');
  });

  it('uses the enabled one when the other is switched off', () => {
    expect(resolveFeishuPluginId([
      { id: 'feishu', enabled: false },
      { id: 'xd-feishu', enabled: true },
    ])).toBe('xd-feishu');
    expect(resolveFeishuPluginId([
      { id: 'feishu', enabled: true },
      { id: 'xd-feishu', enabled: false },
    ])).toBe('feishu');
  });

  it('falls back to the internal plugin when neither is installed', () => {
    expect(resolveFeishuPluginId([])).toBe('xd-feishu');
    expect(resolveFeishuPluginId([other, { id: 'feishu-delegate', enabled: true }])).toBe('xd-feishu');
  });

  it('lists the public plugin before the internal one', () => {
    expect(FEISHU_PLUGIN_IDS).toEqual(['feishu', 'xd-feishu']);
  });
});
