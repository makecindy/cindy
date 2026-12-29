import { expect, it } from 'vitest';
import { getApprovedGhostHostUi, type InstalledGhost } from '../../../../../../shared/ghost';
import { companionTabs, MAX_COMPANION_TABS_PER_PLUGIN } from '../companionTabs';

function fixture(
  id: string,
  overrides?: {
    enabled?: boolean;
    approved?: boolean;
    contributions?: Array<Record<string, unknown>>;
    views?: Array<Record<string, unknown>>;
    instanceKey?: string;
    capabilities?: string[];
  },
) {
  const views = overrides?.views ?? [{ id: 'panel', title: 'Panel', resourceUri: 'ui://panel', scope: 'task' }];
  const contributions = overrides?.contributions ?? [
    { id: 'one', title: 'One', position: 'companion.tab', view: 'panel', icon: 'activity' },
    { id: 'other-slot', title: 'Other', position: 'sidebar.section', view: 'panel' },
    { id: 'two', title: 'Two', position: 'companion.tab', view: 'panel', arguments: { mode: 'compact' } },
  ];
  const host = { views, contributions, capabilities: overrides?.capabilities };
  const approved = overrides?.approved ?? true;
  return {
    enabled: overrides?.enabled ?? true,
    instanceKey: overrides?.instanceKey,
    approval: approved
      ? {
          state: 'approved',
          revision: 1,
          subjects: [
            ...views.map((view) => ({
              key: `view:${String(view.id)}`,
              detail: JSON.stringify({ resource: view.resourceUri, scope: view.scope ?? 'global' }),
            })),
            ...contributions.map((item) => ({
              key: `contribution:${String(item.id)}`,
              detail: JSON.stringify({
                position: item.position,
                kind: item.kind ?? 'button',
                view: item.view,
                ...(item.arguments ? { arguments: item.arguments } : {}),
              }),
            })),
          ],
        }
      : { state: 'legacy-unapproved' },
    manifest: {
      schemaVersion: 3,
      id,
      name: id,
      mcpApps: {
        ui: {
          resources: [{ uri: 'ui://panel', file: 'ui/panel.html' }],
          tools: {},
        },
        host,
      },
    },
  } as unknown as InstalledGhost;
}

it('reads approved companion.tab contributions in order and skips disabled, unapproved, or other slots', () => {
  const a = fixture('first');
  const b = fixture('second');
  expect(getApprovedGhostHostUi(a)).toBeTruthy();
  const tabs = companionTabs([a, b]);
  expect(tabs.map((row) => row.label)).toEqual(['One', 'Two', 'One', 'Two']);
  expect(tabs.map((row) => row.viewId)).toEqual(['panel', 'panel', 'panel', 'panel']);
  expect(tabs[1]?.input).toEqual({ mode: 'compact' });
  expect(new Set(tabs.map((row) => row.id)).size).toBe(4);
  expect(companionTabs([fixture('disabled', { enabled: false })])).toEqual([]);
  expect(companionTabs([fixture('unapproved', { approved: false })])).toEqual([]);
  expect(
    companionTabs([
      fixture('missing-target', {
        contributions: [{ id: 'bad', title: 'Bad', position: 'companion.tab', view: 'absent' }],
      }),
    ]),
  ).toEqual([]);
});

it('caps companion tabs per plugin and keeps separate installations distinct', () => {
  const many = Array.from({ length: MAX_COMPANION_TABS_PER_PLUGIN + 3 }, (_, i) => ({
    id: `tab-${i}`,
    title: `Tab ${i}`,
    position: 'companion.tab',
    view: 'panel',
  }));
  expect(companionTabs([fixture('capped', { contributions: many })])).toHaveLength(MAX_COMPANION_TABS_PER_PLUGIN);
  const tabs = companionTabs([
    fixture('same', { instanceKey: '_ns__local__same' }),
    fixture('same', { instanceKey: '_ns__team__same' }),
  ]);
  expect(tabs.map((tab) => tab.id)).toEqual([
    'plugin:_ns__local__same:one',
    'plugin:_ns__local__same:two',
    'plugin:_ns__team__same:one',
    'plugin:_ns__team__same:two',
  ]);
});

it('limits remote views to individually opted-in contributions with a matching approved namespace', () => {
  const view = { id: 'panel', title: 'Panel', resourceUri: 'ui://panel', scope: 'global' };
  const ghost = fixture('sample', {
    capabilities: ['context'],
    instanceKey: '_ns__local__sample',
    views: [view],
    contributions: [
      { id: 'a', title: 'A', position: 'companion.tab', view: 'panel', remoteSessions: true },
      { id: 'b', title: 'B', position: 'companion.tab', view: 'panel' },
    ],
  });

  Object.assign(ghost.manifest, { deviceSync: true, agent: { companions: true } });
  Object.assign(ghost, { namespace: 'local', namespaceState: 'confirmed', companionsCapabilityApproved: true });
  expect(companionTabs([ghost], true).map(t => t.label)).toEqual(['A']);
  expect(companionTabs([ghost]).map(t => t.label)).toEqual(['A', 'B']);
  for (const denied of [
    { ...ghost, enabled: false },
    { ...ghost, namespace: 'another' },
    { ...ghost, namespaceState: 'pending' as const },
    { ...ghost, companionsCapabilityApproved: undefined },
    { ...ghost, manifest: { ...ghost.manifest, deviceSync: undefined } },
    { ...ghost, manifest: { ...ghost.manifest, agent: undefined } },
    { ...ghost, approval: { state: 'legacy-unapproved' as const } },
  ]) expect(companionTabs([denied], true)).toEqual([]);
  view.scope = 'task';
  expect(companionTabs([ghost], true)).toEqual([]);
});
