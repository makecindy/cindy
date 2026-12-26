// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import * as jsxRuntime from 'react/jsx-runtime';
import { act, Children, createContext, forwardRef, Fragment, isValidElement, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import { getRemoteSessionPreviewCollapse, toRemoteSessionListItem } from '@cindy/maker-shared/session-list';
import {
  configureReorderDragPan,
  createDragOrHoldOptionsController,
  REORDER_DRAG_HOLD_MS,
} from '@/session/dragOrHoldOptions';
import { projectDropIndexFromY, resolveVirtualizedDropIndex } from '@/session/homeProjectOrder';
import { reorderPinnedItemByDropIndex } from '@/session/homeSections';
import { buildHomeProjectChildOffsets, resolveHomeProjectChildAnchor, resolveHomeProjectChildWindow, shouldWindowHomeProjectChildren } from '@/session/homeProjectChildWindow';
import type { HomeActiveSelection } from '@/session/HomeActiveSelectionContext';
import { i18n } from '@/i18n';
import { SUPPORTED_LOCALES } from '@/i18n/locale';
import { automationGroupPreview } from '@/session/automationGroupPreview';
import { buildMobileHomePresentation } from '@/session/mobileHome';
import { resolveMobileCollapsedGroupStatus } from '@/session/sessionRightStatus';
import type { RemoteAutomationSessionGroup } from '@/session/sessionList';

const source = ts.createSourceFile('HomeSurface.tsx', readFileSync(resolve(process.cwd(), 'src/session/HomeSurface.tsx'), 'utf8'),
  ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const homeFunctions = (names: readonly string[]) => source.statements.filter((node): node is ts.FunctionDeclaration =>
  ts.isFunctionDeclaration(node) && node.name !== undefined && names.includes(node.name.text));
const automationPreviewSource = homeFunctions(['resolveHomeAutomationPreview']).map(node => node.getText(source)).join('\n');
const compiled = ts.transpileModule([automationPreviewSource, ...homeFunctions(['AutomationGroupChildren']).map(node => node.getText(source))].join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

type RecordedPanConfig = {
  activateAfterLongPress?: number;
  activeOffsetX?: number | [number, number];
  activeOffsetY?: number | [number, number];
  failOffsetX?: number | [number, number];
  failOffsetY?: number | [number, number];
  minDistance?: number;
};

function evaluatePanMoveBeforeLongPress(
  config: RecordedPanConfig,
  dx: number,
  dy: number,
): 'fail' | 'activate' | 'possible' {
  const distSq = dx * dx + dy * dy;
  if (config.activateAfterLongPress !== undefined && distSq > 100) return 'fail';
  if (Array.isArray(config.failOffsetX) && (dx < config.failOffsetX[0] || dx > config.failOffsetX[1])) return 'fail';
  if (Array.isArray(config.failOffsetY) && (dy < config.failOffsetY[0] || dy > config.failOffsetY[1])) return 'fail';
  if (Array.isArray(config.activeOffsetX) && (dx < config.activeOffsetX[0] || dx > config.activeOffsetX[1])) return 'activate';
  if (Array.isArray(config.activeOffsetY) && (dy < config.activeOffsetY[0] || dy > config.activeOffsetY[1])) return 'activate';
  const minDistSq = config.activateAfterLongPress !== undefined
    ? Math.max(100, config.minDistance !== undefined ? config.minDistance * config.minDistance : 0)
    : config.minDistance !== undefined ? config.minDistance * config.minDistance : Number.NaN;
  if (!Number.isNaN(minDistSq) && distSq >= minDistSq) return 'activate';
  return 'possible';
}

function createRecordedPan() {
  const callbacks: Record<string, ((event?: unknown, success?: boolean) => void) & { __closure?: object }> = {};
  const config: RecordedPanConfig = {};
  const pan: Record<string, (...args: any[]) => unknown> = {};
  for (const method of [
    'activateAfterLongPress', 'activeOffsetX', 'activeOffsetY',
    'failOffsetX', 'failOffsetY', 'minDistance',
    'onStart', 'onUpdate', 'onFinalize',
  ]) {
    pan[method] = (value: any) => {
      if (method.startsWith('on')) callbacks[method] = value;
      else (config as Record<string, unknown>)[method] = value;
      return pan;
    };
  }
  return { callbacks, config, pan };
}

function extractGestureInitializer(functionName: string, variableName: string): string {
  const fn = source.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node)
    && node.name?.text === functionName)!;
  let gesture: ts.VariableDeclaration | undefined;
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === variableName) gesture = node;
    ts.forEachChild(node, visit);
  }
  visit(fn);
  if (!gesture?.initializer) throw new Error(`Missing ${variableName} in ${functionName}`);
  return gesture.initializer.getText(source);
}

it('keeps task data out of the project drag worklet and requires long press before project/pinned drag activates', () => {
  const require = createRequire(import.meta.url);
  const { transformSync } = require('@babel/core');
  const projectCode = transformSync(`function build(project, onDragStart, onDragMove, onDragEnd) {
    const kind = 'project', displayTitle = project.title;
    return ${extractGestureInitializer('ProjectRow', 'dragGesture')};
  }`, {
    filename: __filename, babelrc: false, configFile: false,
    plugins: [require.resolve('react-native-worklets/plugin')],
  }).code;
  const projectPan = createRecordedPan();
  const buildProject = new Function(
    'Gesture', 'useMemo', 'runOnJS', 'REORDER_DRAG_HOLD_MS', 'configureReorderDragPan',
    `${projectCode}; return build;`,
  )(
    { Pan: () => projectPan.pan }, (factory: () => unknown) => factory(), (callback: unknown) => callback,
    REORDER_DRAG_HOLD_MS, configureReorderDragPan,
  );
  const start = vi.fn(), move = vi.fn(), finish = vi.fn();
  const project = { key: 'project', title: 'Project', sessionCount: 1,
    get sessions(): never { throw new Error('task data crossed into a gesture worklet'); } };
  buildProject(project, start, move, finish);

  const pinnedCode = transformSync(`function build(pinnedSessionId, handlePinnedDragStart, onPinnedDragStart, onPinnedDragMove, onPinnedDragEnd) {
    return ${extractGestureInitializer('HomeListRowInner', 'pinnedDragGesture')};
  }`, {
    filename: __filename, babelrc: false, configFile: false,
    plugins: [require.resolve('react-native-worklets/plugin')],
  }).code;
  const pinnedPan = createRecordedPan();
  const buildPinned = new Function(
    'Gesture', 'useMemo', 'runOnJS', 'REORDER_DRAG_HOLD_MS', 'configureReorderDragPan',
    `${pinnedCode}; return build;`,
  )(
    { Pan: () => pinnedPan.pan }, (factory: () => unknown) => factory(), (callback: unknown) => callback,
    REORDER_DRAG_HOLD_MS, configureReorderDragPan,
  );
  const pinnedStart = vi.fn(), pinnedMove = vi.fn(), pinnedFinish = vi.fn();
  buildPinned('session-1', pinnedStart, vi.fn(), pinnedMove, pinnedFinish);

  const visited = new Set<object>();
  function inspect(value: unknown) {
    if (!value || typeof value !== 'object' || visited.has(value)) return;
    visited.add(value);
    Object.values(value).forEach(inspect);
  }
  expect(projectPan.callbacks.onStart.__closure).toBeDefined();
  expect(pinnedPan.callbacks.onStart.__closure).toBeDefined();
  expect(() => Object.values(projectPan.callbacks).forEach(callback => inspect(callback.__closure))).not.toThrow();

  for (const [label, config] of [['project', projectPan.config], ['pinned', pinnedPan.config]] as const) {
    expect(evaluatePanMoveBeforeLongPress(config, 0, 8.5), `${label} dy=8.5`).toBe('possible');
    expect(evaluatePanMoveBeforeLongPress(config, 0, -9), `${label} dy=-9`).toBe('possible');
    expect(evaluatePanMoveBeforeLongPress(config, 0, 10), `${label} dy=10`).toBe('possible');
    expect(evaluatePanMoveBeforeLongPress(config, 0, 15), `${label} dy=15`).toBe('fail');
    expect(evaluatePanMoveBeforeLongPress(config, 12, 0), `${label} dx=12`).toBe('fail');
    expect(evaluatePanMoveBeforeLongPress(config, -12, 0), `${label} dx=-12`).toBe('fail');
    expect(config.activateAfterLongPress, label).toBe(REORDER_DRAG_HOLD_MS);
    expect(config.activeOffsetY, label).toBeUndefined();
    expect(config.activeOffsetX, label).toBeUndefined();
    expect(config.failOffsetX, label).toBeUndefined();
    expect(config.failOffsetY, label).toBeUndefined();
  }

  projectPan.callbacks.onStart({ absoluteY: 140 });
  projectPan.callbacks.onUpdate({ absoluteY: 160 });
  projectPan.callbacks.onFinalize();
  expect(start).toHaveBeenCalledWith({ absoluteY: 140, count: 1, key: 'project', title: 'Project' });
  expect(move).toHaveBeenCalledWith(160);
  expect(finish).toHaveBeenCalledOnce();

  pinnedPan.callbacks.onStart({ absoluteY: 220 });
  pinnedPan.callbacks.onUpdate({ absoluteY: 260 });
  pinnedPan.callbacks.onFinalize({}, false);
  expect(pinnedStart).toHaveBeenCalledWith(220);
  expect(pinnedMove).toHaveBeenCalledWith(260);
  expect(pinnedFinish).toHaveBeenCalledOnce();
  expect(pinnedFinish).toHaveBeenCalledWith(false);
});

it('discards a cancelled pinned drag and saves only the next successful drop', () => {
  const { callbacks, pan } = createRecordedPan();
  const row = (y: number) => ({
    measureInWindow: (measure: (x: number, y: number, width: number, height: number) => void) => measure(0, y, 320, 50),
  });
  const setPinnedOrder = vi.fn(), saveHomeViewPreferences = vi.fn(), setPinnedDrag = vi.fn();
  const pinnedDragRef = { current: null };
  const identity = (value: unknown) => value;
  const dependencies = {
    useStableCallback: identity, useCallback: identity, useMemo: (factory: () => unknown) => factory(),
    Gesture: { Pan: () => pan }, runOnJS: identity, configureReorderDragPan,
    swipeRegistry: { closeOpenRow: vi.fn() }, playHaptic: vi.fn(),
    pinnedSessionId: 'a', visiblePins: ['a', 'b'].map(id => ({ session: { id, pinnedAt: 't' } })),
    pinnedRowRefs: { current: new Map([['a', row(0)], ['b', row(50)]]) }, homeRootRef: { current: row(0) },
    pinnedDragHoldControllerRef: { current: createDragOrHoldOptionsController() },
    pinnedDragEpochRef: { current: 0 }, pinnedDragRef, pinnedDragY: { value: 0 }, setPinnedDrag,
    accountGeneration: 1, homeAccountGenerationRef: { current: 1 }, preferenceOwner: 'owner',
    projectDropIndexFromY, resolveVirtualizedDropIndex, reorderPinnedItemByDropIndex,
    viewPrefsTouchedRef: { current: false }, pinnedOrder: [], setPinnedOrder, saveHomeViewPreferences,
  };
  const code = ts.transpileModule(`
    const onPinnedDragStart = ${extractGestureInitializer('HomeScreenContent', 'beginPinnedDrag')};
    const onPinnedDragMove = ${extractGestureInitializer('HomeScreenContent', 'movePinnedDrag')};
    const onPinnedDragEnd = ${extractGestureInitializer('HomeScreenContent', 'endPinnedDrag')};
    const handlePinnedDragStart = absoluteY => onPinnedDragStart({ absoluteY, key: pinnedSessionId, title: 'A' });
    ${extractGestureInitializer('HomeListRowInner', 'pinnedDragGesture')};
  `, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function(...Object.keys(dependencies), code)(...Object.values(dependencies));

  const dragAcrossRow = () => {
    callbacks.onStart({ absoluteY: 22 });
    callbacks.onUpdate({ absoluteY: 102 });
    expect(setPinnedDrag).toHaveBeenLastCalledWith(expect.objectContaining({ hoverIndex: 1 }));
  };
  dragAcrossRow();
  callbacks.onFinalize({}, false);
  expect(pinnedDragRef.current).toBeNull();
  expect(setPinnedDrag).toHaveBeenLastCalledWith(null);
  expect(dependencies.viewPrefsTouchedRef.current).toBe(false);
  expect(setPinnedOrder).not.toHaveBeenCalled();
  expect(saveHomeViewPreferences).not.toHaveBeenCalled();

  dragAcrossRow();
  callbacks.onFinalize({}, true);
  const keys = ['b\0t', 'a\0t'];
  expect(setPinnedOrder).toHaveBeenCalledExactlyOnceWith(keys);
  expect(saveHomeViewPreferences).toHaveBeenCalledExactlyOnceWith({ pinnedOrder: { owner: 'owner', keys } });
});

function renderChildren(count: number, anchor: number, old = false, activeSelection: HomeActiveSelection = {}, entry: {
  group?: RemoteAutomationSessionGroup;
  onOpenGroup?: (group: RemoteAutomationSessionGroup) => void;
  t?: (key: string, params?: Record<string, unknown>) => string;
} = {}) {
  const now = Date.now();
  const items = Array.from({ length: count }, (_, i) => toRemoteSessionListItem({
    id: `s${i}`, title: `Run ${i}`, status: 'active', agentKind: 'codex', model: 'model', workingDir: '/repo',
    createdAt: new Date(now - (old ? 30 * 86400000 : 1000)).toISOString(),
    updatedAt: new Date(now - (old ? 30 * 86400000 : 1000)).toISOString(),
  }, now));
  const onOpenSession = vi.fn();
  const dependencies = {
    exports: {},
    require: () => jsxRuntime,
    useHomeStyles: () => ({}), useTheme: () => ({ colors: {} }),
    useTranslation: () => ({ t: entry.t ?? (() => '') }), useRemoteHomeStatusVersion: () => 0,
    useHighlightedHomeSessionId: () => activeSelection.highlightSidebarSelection ? activeSelection.sessionId : undefined,
    getRemoteSessionPreviewCollapse, PROJECT_PREVIEW_LIMIT: 5,
    remoteSessionStore: { isSessionRunning: () => false },
    useContext: () => ({ scrollY: { value: 0 }, viewportHeight: 800 }), HomeListViewportContext: {},
    useAnimatedRef: () => ({}), useSharedValue: (value: number) => ({ value }), useState: () => [anchor, () => {}],
    useMemo: (factory: () => unknown) => factory(), useStableNumberArray: (values: readonly number[]) => values,
    buildHomeProjectChildOffsets, estimateHomeSessionRowHeight: () => 60,
    useHomeRowDisplay: () => ({ taskInfoFields: ['time'], viewMode: 'list' }),
    shouldWindowHomeProjectChildren, resolveHomeProjectChildWindow,
    PROJECT_CHILD_WINDOW_THRESHOLD: 20, PROJECT_CHILD_WINDOW_OVERSCAN: 4, PROJECT_CHILD_WINDOW_SIZE: 15,
    Reanimated: { View: 'animated-view' }, View: 'view', HomeProjectWindowAnchorTracker: 'tracker',
    HomeSessionRow: 'row', SwipeableSessionRow: 'swipe', Fragment,
    HomeReadingRow: 'button', Pressable: 'button', Text: 'text', ChevronRight: 'chevron', iconSize: {}, iconStroke: {},
  };
  const render = new Function(...Object.keys(dependencies), `${compiled}; return AutomationGroupChildren;`)(...Object.values(dependencies));
  const group = entry.group ?? { key: 'group', items, sessionCount: count };
  const tree = render({ group, testID: 'fixture',
    onOpenSession, onOpenGroup: entry.onOpenGroup ?? (() => {}), inBlock: true, swipe: { registry: {}, onArchive: vi.fn() } });
  const elements: ReactElement<Record<string, any>>[] = [];
  function visit(node: ReactNode) {
    Children.forEach(node, child => {
      if (!isValidElement(child)) return;
      const element = child as ReactElement<Record<string, any>>;
      elements.push(element); visit(element.props.children);
    });
  }
  visit(tree);
  return { elements, group, onOpenSession };
}

it('bounds 200 recent runs before layout, while scrolling, and when reversing to the beginning', () => {
  for (const anchor of [-1, 0, 4, 96, 196, 96, 0]) {
    const { elements, onOpenSession } = renderChildren(200, anchor);
    const rows = elements.filter(node => node.type === 'row');
    expect(rows.length).toBeLessThanOrEqual(23);
    expect(rows.length).toBe(anchor < 0 ? 0 : anchor === 196 ? 15 : 23);
    const spacerHeight = elements.filter(node => node.type === 'view').reduce((sum, node) => sum + (node.props.style?.height ?? 0), 0);
    expect(spacerHeight + rows.length * 60).toBe(200 * 60);
    if (anchor < 0) continue;
    const first = rows[0];
    first.props.onOpenSession(first.props.item);
    expect(onOpenSession).toHaveBeenCalledWith(first.props.item);
    if (anchor === 0) expect(first.props.item.session.id).toBe('s0');
    if (anchor === 196) {
      expect(rows.at(-1)!.props.item.session.id).toBe('s199');
      expect(rows.at(-1)!.props.hideDivider).toBe(true);
    }
  }
});

it('does not eagerly mount runs for multiple unmeasured expanded groups', () => {
  const rows = Array.from({ length: 23 }, () => renderChildren(23, -1).elements)
    .flat().filter(node => node.type === 'row');
  expect(rows).toHaveLength(0);
});

it('preserves small previews and the view-all action for old runs', () => {
  expect(renderChildren(5, -1).elements.filter(node => node.type === 'row')).toHaveLength(5);
  const { elements } = renderChildren(200, -1, true);
  expect(elements.filter(node => node.type === 'row')).toHaveLength(5);
  expect(elements.filter(node => node.type === 'button')).toHaveLength(1);
});

const viewAllRunsLabels: Record<string, string> = {
  de: 'Alle Ausführungen anzeigen',
  en: 'View all runs',
  es: 'Ver todas las ejecuciones',
  fr: 'Voir toutes les exécutions',
  id: 'Lihat semua eksekusi',
  ja: 'すべての実行を表示',
  ko: '실행 모두 보기',
  'pt-BR': 'Ver todas as execuções',
  'pt-PT': 'Ver todas as execuções',
  'zh-CN': '查看全部运行',
  'zh-Hans-x-lzh': '尽览所行',
  'zh-Hant-x-lzh': '盡覽所行',
  'zh-TW': '檢視全部執行',
};

it.each([
  { name: 'active runs only', statusFilter: 'active', active: 60, archived: 0, pinned: 0 },
  { name: 'archived runs with active siblings', statusFilter: 'archived', active: 4, archived: 60, pinned: 0 },
  { name: 'archived runs with a pinned sibling', statusFilter: 'archived', active: 0, archived: 60, pinned: 1 },
] as const)('labels the view-all entry without the filtered count for $name', async ({ statusFilter, active, archived, pinned }) => {
  expect(Object.keys(viewAllRunsLabels).sort()).toEqual([...SUPPORTED_LOCALES].sort());
  const now = Date.UTC(2026, 1, 1);
  const time = new Date(now - 30 * 86400000).toISOString();
  const run = (id: string, status: 'active' | 'archived', pinnedAt: string | null = null) => ({
    id, title: '[Schedule] Weekly', source: 'scheduler', status, pinnedAt, agentKind: 'codex' as const, model: 'model',
    workingDir: '/repo', workspaceKind: 'project' as const, deviceLinkDeviceId: 'device', createdAt: time, updatedAt: time,
  });
  const sessions = [
    ...Array.from({ length: active }, (_, i) => run(`active-${i}`, 'active')),
    ...Array.from({ length: archived }, (_, i) => run(`archived-${i}`, 'archived')),
    ...Array.from({ length: pinned }, (_, i) => run(`pinned-${i}`, 'archived', time)),
  ];
  const home = buildMobileHomePresentation({ sessions, statusFilter, now });
  const item = home.projects[0].sessions[0];
  const group = item.automationGroup!;
  expect(group.sessionCount).toBe(60);
  expect(home.pinned).toHaveLength(pinned);
  const language = i18n.language;
  try {
    for (const locale of SUPPORTED_LOCALES) {
      await i18n.changeLanguage(locale);
      const onOpenGroup = vi.fn();
      const { elements } = renderChildren(0, -1, true, {}, { group, onOpenGroup, t: (key, params) => i18n.t(key, params) });
      const [entry, ...others] = elements.filter(node => node.type === 'button');
      expect(others).toHaveLength(0);
      const text = elements.filter(node => node.type === 'text').map(node => node.props.children);
      expect(text, locale).toEqual([viewAllRunsLabels[locale]]);
      expect(entry.props.accessibilityLabel, locale).toBe(viewAllRunsLabels[locale]);
      expect(entry.props.accessibilityLabel, locale).not.toMatch(/\d/);
      expect(entry.props.accessibilityRole).toBe('button');
      entry.props.onPress();
      expect(onOpenGroup).toHaveBeenCalledExactlyOnceWith(group);
      expect(automationGroupPreview(item, group.sessionCount, i18n.t, now), locale).toContain('60');
      expect(i18n.t('devices.list.viewAllRuns', { count: 6 }), locale).toContain('6');
    }
  } finally {
    await i18n.changeLanguage(language);
  }
});

it('keeps only the selected old run in the iPad sidebar preview without reordering other runs', () => {
  const rows = (selection: HomeActiveSelection, count = 8) => renderChildren(count, -1, true, selection).elements;
  const ids = (elements: ReturnType<typeof rows>) => elements.filter(node => node.type === 'row').map(node => node.props.item.session.id);
  const firstRuns = ['s0', 's1', 's2', 's3', 's4'];
  const sidebar = { highlightSidebarSelection: true };
  const selectedOldRun = rows({ ...sidebar, sessionId: 's6' });
  expect(ids(selectedOldRun)).toEqual([...firstRuns, 's6']);
  expect(selectedOldRun.filter(node => node.type === 'button')).toHaveLength(1);
  expect(ids(rows({ sessionId: 's6' }))).toEqual(firstRuns);
  expect(ids(rows({ ...sidebar, sessionId: 's2' }))).toEqual(firstRuns);
  expect(ids(rows({ ...sidebar, sessionId: 'unrelated' }))).toEqual(firstRuns);
  const lastHiddenRun = rows({ ...sidebar, sessionId: 's5' }, 6);
  expect(ids(lastHiddenRun)).toEqual([...firstRuns, 's5']);
  expect(lastHiddenRun.some(node => node.type === 'button')).toBe(false);
});

it.each([6, 8])('keeps outer list spacer height equal to the rendered rows for an expanded group of %i old runs', (count) => {
  const sidebar = { highlightSidebarSelection: true, sessionId: 's5' };
  const { group, elements } = renderChildren(count, -1, true, sidebar);
  const rowHeight = 60;
  const viewAllHeight = 54;
  const estimateSource = [automationPreviewSource, ...homeFunctions(['estimateHomeProjectChildHeight']).map(node => node.getText(source))].join('\n');
  const estimateCode = ts.transpileModule(estimateSource, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const estimateHeight = new Function('estimateHomeSessionRowHeight', 'getRemoteSessionPreviewCollapse',
    'PROJECT_PREVIEW_LIMIT', 'remoteSessionStore', 'HOME_AUTOMATION_VIEW_ALL_ROW_HEIGHT',
    `${estimateCode}\nreturn estimateHomeProjectChildHeight;`)(
    () => rowHeight, getRemoteSessionPreviewCollapse, 5, { isSessionRunning: () => false }, viewAllHeight,
  );
  const height = estimateHeight({ automationGroup: group }, new Set([group.key]), false, false, sidebar.sessionId);
  const expectedHeight = rowHeight * (1 + elements.filter(node => node.type === 'row').length)
    + viewAllHeight * elements.filter(node => node.type === 'button').length;
  const offsets = buildHomeProjectChildOffsets([height, ...Array.from({ length: 30 }, () => rowHeight)]);
  expect(resolveHomeProjectChildWindow({ anchor: 4, childOffsets: offsets, overscan: 3, windowSize: 15 }).leadingSpacerHeight)
    .toBe(expectedHeight);
});

it('connects native layout and scroll measurements through the real tracker to rendered rows', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const tracker = source.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node)
    && node.name?.text === 'HomeProjectWindowAnchorTracker')!;
  const trackerCode = ts.transpileModule(tracker.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  let prepare!: () => number | null;
  let react!: (next: number | null, previous: number | null) => void;
  let onLayout!: () => void;
  let pageY: number | null = 200;
  let scrollOffset = 0;
  const readScroll = vi.fn(() => scrollOffset);
  const scrollY = { get value() { return readScroll(); } };
  const Viewport = createContext<{ scrollY: { readonly value: number }; viewportHeight: number } | null>(null);
  const container = document.createElement('div');
  const NativeView = forwardRef<HTMLDivElement, { children?: ReactNode; onLayout(): void; testID: string }>(
    function NativeView({ children, onLayout: callback, testID }, ref) {
      onLayout = callback;
      return <div ref={ref} data-testid={testID}>{children}</div>;
    },
  );
  const measure = vi.fn((ref: { current: HTMLElement | null }) => {
    expect(ref.current).toBe(container.querySelector('[data-testid="fixture.automationGroupChildren"]'));
    return pageY === null ? null : { pageY };
  });
  const dependencies = {
    exports: {}, require: () => jsxRuntime,
    useHomeStyles: () => ({}), useTheme: () => ({ colors: {} }),
    useTranslation: () => ({ t: () => '' }), useRemoteHomeStatusVersion: () => 0,
    useHighlightedHomeSessionId: () => undefined,
    getRemoteSessionPreviewCollapse, PROJECT_PREVIEW_LIMIT: 5,
    remoteSessionStore: { isSessionRunning: () => false },
    useContext, HomeListViewportContext: Viewport, useState, useMemo, useStableNumberArray: (values: readonly number[]) => values,
    useAnimatedRef: () => useRef(null), useSharedValue: (value: number) => useRef({ value }).current,
    useAnimatedReaction: (p: typeof prepare, r: typeof react) => { prepare = p; react = r; },
    measure, runOnJS: (callback: unknown) => callback,
    buildHomeProjectChildOffsets, estimateHomeSessionRowHeight: () => 60,
    useHomeRowDisplay: () => ({ taskInfoFields: ['time'], viewMode: 'list' }),
    shouldWindowHomeProjectChildren, resolveHomeProjectChildWindow, resolveHomeProjectChildAnchor,
    PROJECT_CHILD_WINDOW_THRESHOLD: 20, PROJECT_CHILD_WINDOW_OVERSCAN: 4,
    PROJECT_CHILD_WINDOW_SIZE: 15, PROJECT_CHILD_WINDOW_SHIFT: 4,
    Reanimated: { View: NativeView }, View: ({ style }: { style: { height: number } }) => <div data-spacer={style.height} />,
    HomeSessionRow: ({ item, onOpenSession }: { item: ReturnType<typeof toRemoteSessionListItem>; onOpenSession(item: unknown): void }) =>
      <button data-row={item.session.id} onClick={() => onOpenSession(item)}>{item.title}</button>,
    Fragment,
  };
  const Group = new Function(...Object.keys(dependencies), `${compiled}\n${trackerCode}\nreturn AutomationGroupChildren;`)(...Object.values(dependencies));
  const now = Date.now();
  const items = Array.from({ length: 200 }, (_, i) => toRemoteSessionListItem({
    id: `s${i}`, title: `Run ${i}`, status: 'active', agentKind: 'codex', model: 'model', workingDir: '/repo',
    createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(),
  }, now));
  const open = vi.fn();
  const root = createRoot(container);
  const rows = () => [...container.querySelectorAll<HTMLButtonElement>('[data-row]')];
  let previous: number | null = null;
  function frame(nextPageY: number | null, offset: number) {
    pageY = nextPageY; scrollOffset = offset; readScroll.mockClear();
    act(() => { const next = prepare(); react(next, previous); previous = next; });
    expect(readScroll).toHaveBeenCalled();
    expect(rows().length).toBeLessThanOrEqual(23);
  }
  try {
    act(() => root.render(<Viewport.Provider value={{ scrollY, viewportHeight: 800 }}>
      <Group group={{ key: 'group', items, sessionCount: 200 }} testID="fixture" onOpenSession={open} />
    </Viewport.Provider>));
    frame(2400, 0);
    expect(measure).not.toHaveBeenCalled();
    expect(rows()).toHaveLength(0);
    act(() => onLayout());
    frame(2400, 0);
    expect(rows()).toHaveLength(0);
    frame(1200, 1200);
    expect(rows()).toHaveLength(23);
    expect(rows()[0].dataset.row).toBe('s0');
    frame(200, 2200);
    expect(rows()[0].dataset.row).toBe('s0');
    frame(-6000, 6200);
    expect(rows()[0].dataset.row).toBe('s96');
    act(() => rows()[0].click());
    expect(open).toHaveBeenLastCalledWith(items[96]);
    frame(null, 6500);
    expect(rows()[0].dataset.row).toBe('s96');
    frame(-11800, 12000);
    expect(rows().at(-1)?.dataset.row).toBe('s199');
    frame(-12000, 12200);
    expect(rows().at(-1)?.dataset.row).toBe('s199');
    frame(-13000, 13200);
    expect(rows()).toHaveLength(0);
    frame(-12400, 12600);
    expect(rows().at(-1)?.dataset.row).toBe('s199');
    frame(-11800, 12000);
    expect(rows().at(-1)?.dataset.row).toBe('s199');
    frame(200, 0);
    expect(rows()[0].dataset.row).toBe('s0');
    const spacers = [...container.querySelectorAll<HTMLElement>('[data-spacer]')]
      .reduce((sum, node) => sum + Number(node.dataset.spacer), 0);
    expect(spacers + rows().length * 60).toBe(12000);
  } finally { act(() => root.unmount()); }
});

function createProjectRowHarness(options: {
  initialRunningIds: readonly string[];
  initialOrcaLeadRunningIds?: readonly string[];
  projectMuted?: boolean;
}) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const runningIds = new Set(options.initialRunningIds);
  const statusListeners = new Set<() => void>();
  let isSessionRunningCalls = 0;
  let collapsedStatusCalls = 0;
  let previewCollapseCalls = 0;
  let estimateHeightCalls = 0;
  let buildOffsetsCalls = 0;
  let renderCalls = 0;
  let lastWindowStart = -1;
  let lastLeadingSpacerHeight = -1;
  let lastHeaderProps: Record<string, any> | null = null;
  let lastCollapsedDotTestID: string | null = null;
  let lastPulseRunning: boolean | null = null;
  let triggerWindowAnchor: ((anchor: number) => void) | null = null;
  let lastWindowingEnabled = false;
  let lastChildOffsets: readonly number[] = [];

  const projectRowDecls = source.statements.filter((node): node is ts.FunctionDeclaration | ts.VariableStatement => {
    if (ts.isFunctionDeclaration(node)) {
      return node.name?.text === 'ProjectRow' || node.name?.text === 'parseCollapsedProjectStatusKey' || node.name?.text === 'useStableNumberArray';
    }
    if (ts.isVariableStatement(node)) {
      return node.declarationList.declarations.some((decl) =>
        ts.isIdentifier(decl.name) && (decl.name.text === 'EMPTY_PROJECT_PREVIEW' || decl.name.text === 'EMPTY_NUMBER_ARRAY'));
    }
    return false;
  });
  const projectRowCode = ts.transpileModule(
    projectRowDecls.map((node) => node.getText(source)).join('\n'),
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } },
  ).outputText;

  const OrcaLeadRunningSessions = createContext<ReadonlySet<string>>(new Set(options.initialOrcaLeadRunningIds ?? []));
  const remoteSessionStore = {
    isSessionRunning: (sessionId: string) => {
      isSessionRunningCalls += 1;
      return runningIds.has(sessionId);
    },
    subscribeHomeStatus: (listener: () => void) => {
      statusListeners.add(listener);
      return () => { statusListeners.delete(listener); };
    },
  };
  const CaptureHeader = (props: Record<string, any>) => {
    lastHeaderProps = props;
    renderCalls += 1;
    return <div data-header="true">{props.children}</div>;
  };
  const CapturePulse = ({ running, children }: { running: boolean; children?: ReactNode }) => {
    lastPulseRunning = running;
    return <>{children}</>;
  };
  const CaptureDot = ({ testID }: { testID?: string }) => {
    if (testID?.startsWith('home.projectCollapsedStatus.')) lastCollapsedDotTestID = testID;
    return null;
  };
  const CaptureTracker = ({ childOffsets, onAnchorChange }: { childOffsets: readonly number[]; onAnchorChange: (next: number) => void }) => {
    lastChildOffsets = childOffsets;
    triggerWindowAnchor = onAnchorChange;
    return null;
  };
  const CaptureChildren = ({ children }: { children?: ReactNode }) => {
    lastLeadingSpacerHeight = 0;
    lastWindowStart = 0;
    const list = Children.toArray(children).filter(isValidElement) as ReactElement<Record<string, any>>[];
    const spacer = list.find((node) => node.type === CaptureDot && node.props.pointerEvents === 'none' && typeof node.props.style?.height === 'number');
    if (spacer) lastLeadingSpacerHeight = spacer.props.style.height;
    const firstRow = list.find((node) => node.props.nested && isValidElement(node.props.children) && (node.props.children as ReactElement<Record<string, any>>).props?.item);
    if (firstRow) {
      const inner = firstRow.props.children as ReactElement<Record<string, any>>;
      lastWindowStart = Number(inner.props.item.session.id.slice(1));
    }
    return <>{children}</>;
  };
  const CaptureGroup = ({ children }: { children?: ReactNode }) => {
    lastWindowingEnabled = Children.toArray(children).some((child) => isValidElement(child) && child.type === CaptureTracker);
    return <>{children}</>;
  };
  const ProjectRow = new Function(
    'exports', 'require', 'useState', 'useMemo', 'useCallback', 'useEffect', 'useContext', 'useRef', 'useSyncExternalStore',
    'useHomePopupState', 'useRemoteDeviceProjectAliasSnapshot', 'resolveProjectNotificationsMuted',
    'HOST_PROJECT_SETTINGS_VERSION_NOTIFICATIONS_MUTED', 'useHomeStyles', 'useTheme', 'useTranslation',
    'OrcaLeadRunningSessions', 'remoteSessionStore', 'resolveMobileCollapsedGroupStatus',
    'getRemoteSessionPreviewCollapse', 'PROJECT_PREVIEW_LIMIT', 'HOME_PROJECT_HEADER_HEIGHT',
    'useSharedValue', 'useHomeRowDisplay', 'useAnimatedRef', 'useDisclosurePrepare', 'useHighlightedHomeSessionId',
    'estimateHomeProjectChildHeight', 'buildHomeProjectChildOffsets', 'shouldWindowHomeProjectChildren',
    'PROJECT_CHILD_WINDOW_THRESHOLD', 'resolveHomeProjectChildWindow', 'PROJECT_CHILD_WINDOW_OVERSCAN',
    'PROJECT_CHILD_WINDOW_SIZE', 'isHomeProjectMachineLabelVisible', 'configureReorderDragPan',
    'Gesture', 'runOnJS', 'SESSION_ROW_LONG_PRESS_MS', 'conversationSearchAllowsLocalWrites',
    'HomeReadingRow', 'DisclosureChevron', 'SessionStatusPulse', 'MessagesSquare', 'Hammer', 'Timer',
    'MessageCircle', 'Folder', 'FolderOpen', 'BellOff', 'HomeProjectMachineLabel', 'StatusSwap',
    'DisclosureGroupView', 'DisclosureItem', 'ProjectSettingsSheet', 'HomeProjectWindowAnchorTracker',
    'SwipeableProjectHeader', 'GestureDetector', 'HomeSessionRow', 'SwipeableSessionRow',
    'View', 'Text', 'iconSize', 'iconStroke',
    `${projectRowCode}; return ProjectRow;`,
  )(
    {},
    () => jsxRuntime,
    useState,
    useMemo,
    useCallback,
    useEffect,
    useContext,
    useRef,
    useSyncExternalStore,
    (initial: boolean) => useState(initial),
    () => ({ ownerStamp: 'owner', settingsVersion: 1 }),
    () => options.projectMuted === true,
    1,
    () => ({}),
    () => ({ colors: {} }),
    () => ({ t: (key: string) => key }),
    OrcaLeadRunningSessions,
    remoteSessionStore,
    (items: unknown, isRunning: (id: string) => boolean) => {
      collapsedStatusCalls += 1;
      return resolveMobileCollapsedGroupStatus(items as never, isRunning);
    },
    (items: unknown, opts: unknown) => {
      previewCollapseCalls += 1;
      return getRemoteSessionPreviewCollapse(items as never, opts as never);
    },
    5,
    56,
    (value: number) => useRef({ value }).current,
    () => ({ viewMode: 'list', taskInfoFields: ['time'] }),
    () => useRef(null),
    () => () => {},
    () => undefined,
    () => {
      estimateHeightCalls += 1;
      return 60;
    },
    (heights: readonly number[]) => {
      buildOffsetsCalls += 1;
      return buildHomeProjectChildOffsets(heights);
    },
    shouldWindowHomeProjectChildren,
    20,
    resolveHomeProjectChildWindow,
    4,
    15,
    () => false,
    (pan: unknown) => pan,
    { Pan: () => ({ onStart: () => ({ onUpdate: () => ({ onFinalize: () => ({}) }) }) }) },
    (fn: unknown) => fn,
    500,
    () => false,
    CaptureHeader,
    () => null,
    CapturePulse,
    () => null,
    () => null,
    () => null,
    () => null,
    () => null,
    () => null,
    () => null,
    () => null,
    ({ children }: { children?: ReactNode }) => {
      lastCollapsedDotTestID = null;
      return <>{children}</>;
    },
    CaptureGroup,
    ({ testID, children }: { testID?: string; children?: ReactNode }) =>
      testID === 'home.projectChildren' ? <CaptureChildren>{children}</CaptureChildren> : <>{children}</>,
    () => null,
    CaptureTracker,
    ({ children }: { children?: ReactNode }) => <>{children}</>,
    ({ children }: { children?: ReactNode }) => <>{children}</>,
    () => null,
    ({ children }: { children?: ReactNode }) => <>{children}</>,
    CaptureDot,
    ({ children }: { children?: ReactNode }) => <>{children}</>,
    {},
    {},
  );

  const container = document.createElement('div');
  const root = createRoot(container);
  const resetCounters = () => {
    isSessionRunningCalls = 0;
    collapsedStatusCalls = 0;
    previewCollapseCalls = 0;
    estimateHeightCalls = 0;
    buildOffsetsCalls = 0;
    renderCalls = 0;
  };
  const render = (props: {
    sessions: ReturnType<typeof toRemoteSessionListItem>[];
    collapsed: boolean;
    showAll?: boolean;
    orcaLeadRunningIds?: readonly string[];
  }) => {
    const project = {
      key: 'proj-1',
      title: 'Project 1',
      workingDir: '/repo',
      deviceId: 'dev-1',
      deviceName: 'Mac',
      sessions: props.sessions,
      sessionCount: props.sessions.length,
    };
    act(() => {
      root.render(
        <OrcaLeadRunningSessions.Provider value={new Set(props.orcaLeadRunningIds ?? options.initialOrcaLeadRunningIds ?? [])}>
          <ProjectRow
            collapsed={props.collapsed}
            expandedAutomationGroups={[]}
            homeScrollY={{ value: 0 }}
            kind="project"
            onNewTask={() => {}}
            onOpenAutomationGroup={() => {}}
            onOpenProject={() => {}}
            onOpenSession={() => {}}
            onSearchProject={() => {}}
            onToggle={() => {}}
            onToggleAutomationGroup={() => {}}
            project={project}
            showAll={props.showAll ?? false}
            viewportHeight={800}
          />
        </OrcaLeadRunningSessions.Provider>,
      );
    });
  };
  const notifyStatus = () => {
    act(() => {
      for (const listener of statusListeners) listener();
    });
  };
  const setRunning = (id: string, running: boolean) => {
    if (running) runningIds.add(id);
    else runningIds.delete(id);
  };
  const setWindowAnchor = (anchor: number) => {
    act(() => {
      triggerWindowAnchor?.(anchor);
    });
  };
  return {
    render,
    notifyStatus,
    setRunning,
    setWindowAnchor,
    resetCounters,
    unmount: () => act(() => root.unmount()),
    counts: () => ({ isSessionRunningCalls, collapsedStatusCalls, previewCollapseCalls, estimateHeightCalls, buildOffsetsCalls, renderCalls }),
    state: () => ({
      accessibilityValue: lastHeaderProps?.accessibilityValue?.text ?? null,
      dotTestID: lastCollapsedDotTestID,
      pulseRunning: lastPulseRunning,
      windowingEnabled: lastWindowingEnabled,
      windowStart: lastWindowStart,
      leadingSpacerHeight: lastLeadingSpacerHeight,
      childOffsetsLength: lastChildOffsets.length,
    }),
  };
}

function makePlainSessions(count: number) {
  const now = Date.now();
  return Array.from({ length: count }, (_, i) => toRemoteSessionListItem({
    id: `s${i}`,
    title: `Task ${i}`,
    status: 'active',
    agentKind: 'codex',
    model: 'model',
    workingDir: '/repo',
    createdAt: new Date(now - i * 1000).toISOString(),
    updatedAt: new Date(now - i * 1000).toISOString(),
  }, now));
}

it('reads only aggregated status once and skips hidden child layout when a project group is collapsed', () => {
  const sessions = makePlainSessions(500);
  const harness = createProjectRowHarness({ initialRunningIds: ['s0'] });
  try {
    harness.render({ sessions, collapsed: true });
    const mountCounts = harness.counts();
    expect(mountCounts.collapsedStatusCalls).toBeGreaterThan(0);
    expect(mountCounts.isSessionRunningCalls).toBe(mountCounts.collapsedStatusCalls * 500);
    expect(mountCounts.previewCollapseCalls).toBe(0);
    expect(mountCounts.estimateHeightCalls).toBe(0);
    expect(mountCounts.buildOffsetsCalls).toBe(0);
    expect(mountCounts.renderCalls).toBe(1);
    expect(harness.state().pulseRunning).toBe(true);
    expect(harness.state().dotTestID).toBeNull();
    expect(harness.state().windowingEnabled).toBe(false);

    harness.resetCounters();
    harness.setRunning('s0', false);
    harness.setRunning('s250', true);
    harness.notifyStatus();
    expect(harness.counts()).toEqual({
      isSessionRunningCalls: 500,
      collapsedStatusCalls: 1,
      previewCollapseCalls: 0,
      estimateHeightCalls: 0,
      buildOffsetsCalls: 0,
      renderCalls: 0,
    });
  } finally {
    harness.unmount();
  }
});

it('preserves automation, orca lead, mute masking, and dot priority when collapsed', () => {
  const base = makePlainSessions(3);
  const completedUnread = { ...base[0], liveActivity: { sessionId: base[0].session.id, phase: 'completed' as const, compactDetail: '', attention: true } };
  const awaiting = { ...base[1], pendingInteractionCount: 1 };
  const errorRun = { ...base[2], scheduleInfo: { unreadCount: 1, hasUnreadFailedRun: true, running: false } as typeof base[2]['scheduleInfo'] };
  const automationParent = {
    ...makePlainSessions(1)[0],
    automationGroup: {
      key: 'auto-g',
      baseKey: 'auto-g',
      title: 'Automation',
      sessionIds: [errorRun.session.id, base[2].session.id],
      sessionCount: 2,
      primarySessionId: base[2].session.id,
      children: [],
      items: [errorRun, base[2]],
    },
  };

  const priorityHarness = createProjectRowHarness({ initialRunningIds: ['s0'] });
  try {
    priorityHarness.render({ sessions: [completedUnread, awaiting, automationParent], collapsed: true });
    expect(priorityHarness.state().pulseRunning).toBe(true);
    expect(priorityHarness.state().dotTestID).toBe('home.projectCollapsedStatus.error.proj-1');
    expect(priorityHarness.state().accessibilityValue).toBe('devices.list.a11y.running, devices.list.a11y.taskError');

    priorityHarness.render({ sessions: [completedUnread, awaiting], collapsed: true });
    expect(priorityHarness.state().dotTestID).toBe('home.projectCollapsedStatus.awaiting.proj-1');

    priorityHarness.render({ sessions: [completedUnread], collapsed: true, orcaLeadRunningIds: [completedUnread.session.id] });
    expect(priorityHarness.state().pulseRunning).toBe(true);
    expect(priorityHarness.state().dotTestID).toBeNull();

    priorityHarness.setRunning('s0', false);
    priorityHarness.render({ sessions: [completedUnread], collapsed: true, orcaLeadRunningIds: [] });
    expect(priorityHarness.state().pulseRunning).toBe(false);
    expect(priorityHarness.state().dotTestID).toBe('home.projectCollapsedStatus.done.proj-1');
  } finally {
    priorityHarness.unmount();
  }

  const mutableDone = {
    ...base[0],
    liveActivity: { sessionId: base[0].session.id, phase: 'completed' as const, compactDetail: '', attention: true },
  };
  const mutedHarness = createProjectRowHarness({ initialRunningIds: [], projectMuted: true });
  try {
    mutedHarness.render({ sessions: [mutableDone], collapsed: true });
    expect(mutedHarness.state().dotTestID).toBeNull();
    expect(mutedHarness.state().accessibilityValue).toBeNull();
    mutedHarness.resetCounters();
    mutableDone.liveActivity = { sessionId: base[0].session.id, phase: 'completed' as const, compactDetail: '', attention: false };
    mutedHarness.notifyStatus();
    expect(mutedHarness.counts().renderCalls).toBe(0);

    mutedHarness.render({ sessions: [mutableDone, awaiting], collapsed: true });
    expect(mutedHarness.state().dotTestID).toBe('home.projectCollapsedStatus.awaiting.proj-1');
  } finally {
    mutedHarness.unmount();
  }
});

it('keeps the window anchor and restores child offsets after collapsing and re-expanding', () => {
  const sessions = makePlainSessions(40);
  const harness = createProjectRowHarness({ initialRunningIds: [] });
  try {
    harness.render({ sessions, collapsed: false, showAll: true });
    expect(harness.state().windowingEnabled).toBe(true);
    expect(harness.state().childOffsetsLength).toBe(41);
    harness.setWindowAnchor(20);
    expect(harness.state().windowStart).toBe(16);
    expect(harness.state().leadingSpacerHeight).toBe(16 * 60);

    harness.resetCounters();
    harness.render({ sessions, collapsed: true, showAll: true });
    expect(harness.state().windowingEnabled).toBe(false);
    expect(harness.counts().previewCollapseCalls).toBe(0);
    expect(harness.counts().estimateHeightCalls).toBe(0);
    expect(harness.counts().buildOffsetsCalls).toBe(0);

    harness.resetCounters();
    harness.render({ sessions, collapsed: false, showAll: true });
    expect(harness.state().windowingEnabled).toBe(true);
    expect(harness.state().childOffsetsLength).toBe(41);
    expect(harness.state().windowStart).toBe(16);
    expect(harness.state().leadingSpacerHeight).toBe(16 * 60);
    expect(harness.counts().previewCollapseCalls).toBe(1);
    expect(harness.counts().estimateHeightCalls).toBe(40);
    expect(harness.counts().buildOffsetsCalls).toBe(1);
  } finally {
    harness.unmount();
  }
});
