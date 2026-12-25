import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement, type ReactElement } from 'react';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

const source = ts.createSourceFile('screen.tsx', readFileSync(
  resolve(process.cwd(), 'app/devices/[deviceId].tsx'), 'utf8',
), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let branch = '';
function visit(node: ts.Node) {
  if (ts.isIfStatement(node) && node.expression.getText(source) === 'projectWorkingDir') {
    branch = node.thenStatement.getText(source);
  }
  ts.forEachChild(node, visit);
}
visit(source);
if (!branch) throw new Error('Missing production project-scope render branch');
const compiled = ts.transpileModule('function renderProject() ' + branch, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, jsxFactory: 'createElement' },
}).outputText;

type Element = ReactElement<Record<string, any>>;
function find(element: Element, type: string): Element | undefined {
  if (element?.type === type) return element;
  const children = [element?.props?.children, element?.props?.ListHeaderComponent].flat(Infinity);
  for (const child of children) {
    if (child && typeof child === 'object') {
      const result = find(child, type);
      if (result) return result;
    }
  }
}

function renderProject(searchOpen: boolean, overrides: Record<string, unknown> = {}) {
  const inset = { contentInsetAdjustmentBehavior: 'automatic' };
  const listQueryScope = { deviceId: 'device', filter: 'active' };
  const scope: Record<string, unknown> = {
    createElement, projectWorkingDir: '/project', sections: [], displaySections: [],
    showConnectionBanner: false, showCachedHistoryNotice: false, localNetworkStatus: 'available',
    loading: false, status: 'online', styles: {}, effectiveError: null,
    automationScopeKey: null, listQueryScope, syncedListQueryScope: listQueryScope,
    deviceUnresponsive: false, error: null, connectionIssue: null, lastSyncedAt: 1,
    requestedListFilter: 'active', invoke: vi.fn(), LIST_LIMIT: 200,
    simpleScrollScreenSafeAreaEdges: () => ['left', 'right', 'bottom'],
    simpleScrollInsetProps: inset, usesNativeStackHeader: () => true, headerHeight: 88,
    insets: { left: 0, right: 72 },
    t: (key: string) => key, projectName: 'Project', deviceName: 'Computer', deviceId: 'device',
    goBackGuarded: vi.fn(), guardedPush: vi.fn(), router: {}, loadSessions: vi.fn(), refreshSessions: vi.fn(),
    colors: { textSecondary: 'secondary' }, spacing: { xxl: 24 }, disclosure: { controller: {} },
    viewport: null, searchOpen, searchQuery: '', indexedSearch: { activeFilterCount: 0 },
    searchFilterA11y: '', searchFilterMenu: {}, setSearchQuery: vi.fn(), setSearchOpen: vi.fn(),
    setSearchFilterOpen: vi.fn(), suppressListEmptyState: true, actionOverlays: null,
    ...overrides,
  };
  for (const name of ['SafeAreaView', 'SimpleStackHeader', 'View', 'ListDisclosureScope',
    'SectionList', 'DeviceListCell', 'HomePullRefreshControl', 'HomeSearchBar', 'MainWindowActionGroup',
    'RemoteListSyncingPlaceholder', 'AgentNetRefusalBanner', 'ConnectionBanner', 'EarlierTasksFooter']) scope[name] = name;
  const tree = new Function(...Object.keys(scope), compiled + '; return renderProject();')(
    ...Object.values(scope),
  ) as Element;
  return { tree, inset, setSearchOpen: scope.setSearchOpen };
}

describe('device detail project list native layout', () => {
  it.each([false, true])('delivers scroll-edge/inset/clipping props with searchOpen=%s', (searchOpen) => {
    const { tree, inset, setSearchOpen } = renderProject(searchOpen);
    expect(tree.props.edges).toEqual(['left', 'right', 'bottom']);
    expect(find(tree, 'SimpleStackHeader')?.props.scrollEdge).toBe(true);
    expect(find(tree, 'View')?.props.style[1]).toMatchObject({ left: 0, right: 72 });
    const list = find(tree, 'SectionList')!;
    expect(list.props).toMatchObject({ ...inset, removeClippedSubviews: false });
    expect(list.props.ListFooterComponent).toMatchObject({
      type: 'EarlierTasksFooter', props: { deviceId: 'device', projectWorkingDir: '/project', filter: 'active' },
    });
    const search = find(list.props.ListHeaderComponent, searchOpen ? 'HomeSearchBar' : 'MainWindowActionGroup');
    expect(search).toBeDefined();
    const pull = list.props.refreshControl.props;
    if (searchOpen) {
      expect(search!.props.testIDs.row).toBe('deviceDetail.projectSearchRow');
      expect(search!.props.autoFocus).toBe(true);
      expect(pull.onOpenSearch).toBeUndefined();
    } else {
      expect(search!.props.testID).toBe('deviceDetail.projectSearchActions');
      pull.onOpenSearch();
      expect(setSearchOpen).toHaveBeenCalledWith(true);
    }
  });

  it.each([
    { searchQuery: 'target' }, { loading: true }, { syncedListQueryScope: null },
    { status: 'connecting' }, { showCachedHistoryNotice: true }, { automationScopeKey: 'schedule' },
  ])('hides the project continuation when the current list is unavailable (%j)', (overrides) => {
    const { tree } = renderProject(false, overrides);
    expect(find(tree, 'SectionList')!.props.ListFooterComponent).toBeUndefined();
  });
});
