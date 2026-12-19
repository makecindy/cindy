import { afterEach, expect, it, vi } from 'vitest';

import type { WindowGeometry } from '../platform/windowGeometry';
import { sessionPaneLayout } from '../session/sessionPaneLayout';

const tablet: WindowGeometry = {
  width: 848,
  height: 600,
  insets: { left: 12, right: 12, top: 20, bottom: 20 },
  regularWidth: true,
  regularHeight: true,
  barEdge: 'none',
  regions: [],
  reservedRegionsSupported: true,
};

afterEach(() => vi.unstubAllEnvs());

it('collapses only the ordinary Android sidebar without entering the phone drawer layout', () => {
  vi.stubEnv('EXPO_OS', 'android');
  const open = sessionPaneLayout(tablet, 340);
  expect(open).toMatchObject({ persistent: true, canCollapseSidebar: true, sidebarCollapsed: false, sidebarWidth: 340 });
  expect(sessionPaneLayout(tablet, 340, true)).toMatchObject({
    persistent: true,
    canCollapseSidebar: true,
    sidebarCollapsed: true,
    sidebarWidth: 0,
    resizeBounds: null,
    detail: { x: 12, width: 824 },
  });
  expect(sessionPaneLayout(tablet, 340, false)).toEqual(open);
});

it.each([0, 24])('keeps the two panes on either side of a %idp separating hinge', (width) => {
  vi.stubEnv('EXPO_OS', 'android');
  const folded: WindowGeometry = {
    ...tablet,
    regions: [{ kind: 'division', x: 412, y: 20, width, height: 560 }],
  };
  const open = sessionPaneLayout(folded, 340);
  expect(open).toMatchObject({ persistent: true, canCollapseSidebar: false, resizeBounds: null, detail: { x: 412 + width } });
  expect(sessionPaneLayout(folded, 340, true)).toEqual(open);
});

it('retains the existing phone and iOS navigation geometry', () => {
  vi.stubEnv('EXPO_OS', 'android');
  const phone = { ...tablet, width: 640 };
  expect(sessionPaneLayout(phone, 340, true)).toEqual(sessionPaneLayout(phone, 340));

  vi.stubEnv('EXPO_OS', 'ios');
  expect(sessionPaneLayout(tablet, 340, true)).toEqual(sessionPaneLayout(tablet, 340));
});
