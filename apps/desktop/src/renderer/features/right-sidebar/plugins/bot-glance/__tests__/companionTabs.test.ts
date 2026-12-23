import { expect, it } from 'vitest';
import type { InstalledGhost } from '../../../../../../shared/ghost';
import { companionTabs } from '../companionTabs';

function fixture(id: string) {
  return {
    enabled: true,
    approval: { state: 'approved' },
    manifest: { id, taskView: { html: 'ui/index.html', companionTabs: [
      { id: 'one', title: '一', en: 'One' },
      { id: 'one', title: 'Duplicate' },
      { id: '../bad', title: 'Invalid' },
      { id: 'two', title: '二' },
    ] } },
  } as unknown as InstalledGhost;
}

it('scopes companion tab IDs to the approved plugin and keeps declaration order', () => {
  const a = fixture('first');
  const b = fixture('second');
  const tabs = companionTabs([a, b], 'zh-CN');
  expect(tabs.map(row => row.label)).toEqual(['一', '二', '一', '二']);
  expect(new Set(tabs.map(row => row.id)).size).toBe(4);
  expect(companionTabs([a], 'en')[0]?.label).toBe('One');
  a.enabled = false;
  expect(companionTabs([a], 'en')).toEqual([]);
  expect(companionTabs([{ ...b, approval: { state: 'legacy-unapproved' } }], 'en')).toEqual([]);
});

it('keeps separate installations of the same plugin distinct', () => {
  const tabs = companionTabs([
    { ...fixture('same'), instanceKey: '_ns__local__same' },
    { ...fixture('same'), instanceKey: '_ns__team__same' },
  ], 'en');
  expect(tabs.map(tab => tab.id)).toEqual([
    'plugin:_ns__local__same:one', 'plugin:_ns__local__same:two',
    'plugin:_ns__team__same:one', 'plugin:_ns__team__same:two',
  ]);
});
