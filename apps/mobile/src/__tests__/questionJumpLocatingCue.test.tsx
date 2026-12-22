// @vitest-environment jsdom
import { act, createElement, Fragment, type ComponentProps, type ReactElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { beforeEach, expect, it, vi } from 'vitest';
import { MessageListActionButton } from '../session/MessageListActionButton';

const native = vi.hoisted(() => ({ styles: [] as unknown[], announce: vi.fn() }));

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const pressable = ({
    children, onPress, onPressIn, onPressOut, style, testID, accessibilityLabel, accessibilityRole, accessibilityState,
  }: {
    children?: ReactNode; onPress?: () => void; onPressIn?: () => void; onPressOut?: () => void;
    style?: unknown; testID?: string; accessibilityLabel?: string; accessibilityRole?: string;
    accessibilityState?: { busy?: boolean | undefined; disabled?: boolean | undefined };
  }) => {
    native.styles.push(style);
    return createElement('div', {
      onClick: onPress, onMouseEnter: onPressIn, onMouseLeave: onPressOut,
      'data-testid': testID, 'aria-label': accessibilityLabel, role: accessibilityRole,
      'aria-busy': accessibilityState?.busy === true ? 'true' : undefined,
      'aria-disabled': accessibilityState?.disabled === true ? 'true' : undefined,
    }, children);
  };
  return {
    AccessibilityInfo: { announceForAccessibilityWithOptions: native.announce },
    Animated: {
      Value: class { setValue() {} interpolate() { return 1; } },
      createAnimatedComponent: (component: unknown) => component,
      timing: () => ({ start() {} }),
    },
    Easing: { bezier: () => (t: number) => t },
    Platform: { OS: 'ios' },
    Pressable: pressable,
    StyleSheet: { create: (value: unknown) => value },
  };
});
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => true }));
beforeEach(() => { native.styles.length = 0; native.announce.mockClear(); });

async function renderButton(props: ComponentProps<typeof MessageListActionButton>) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const node = document.createElement('div');
  const root = createRoot(node);
  await act(async () => root.render(createElement(MessageListActionButton, props)));
  return { row: node.firstElementChild as HTMLElement, unmount: () => act(async () => root.unmount()) };
}

const lastOpacity = () => Object.assign({}, ...(native.styles.at(-1) as unknown[]).flat(Infinity).filter(Boolean)).opacity;

it('marks the top row busy and dimmed without taking its press away', async () => {
  const onPress = vi.fn();
  const { row, unmount } = await renderButton({ accessibilityLabel: 'Locating…', busy: true, onPress, testID: 'message.loadEarlierButton', children: 'Locating…' });
  try {
    expect(row.getAttribute('aria-busy')).toBe('true');
    expect(row.getAttribute('aria-disabled')).toBeNull();
    expect(row.textContent).toBe('Locating…');
    expect(lastOpacity()).toBe(0.42);
    row.click();
    expect(onPress).toHaveBeenCalledOnce();
  } finally { await unmount(); }
});

it('leaves an ordinary top row neither busy nor dimmed', async () => {
  const onPress = vi.fn();
  const { row, unmount } = await renderButton({ accessibilityLabel: 'Load earlier', onPress, children: 'Load earlier' });
  try {
    expect(row.getAttribute('aria-busy')).toBeNull();
    expect(row.getAttribute('aria-disabled')).toBeNull();
    expect(row.textContent).toBe('Load earlier');
    expect(lastOpacity()).not.toBe(0.42);
    row.click();
    expect(onPress).toHaveBeenCalledOnce();
  } finally { await unmount(); }
});

it('keeps a disabled top row disabled and does not call it busy on its own', async () => {
  const onPress = vi.fn();
  const { row, unmount } = await renderButton({ accessibilityLabel: 'Load earlier', disabled: true, onPress, children: 'Loading…' });
  try {
    expect(row.getAttribute('aria-busy')).toBeNull();
    expect(row.getAttribute('aria-disabled')).toBe('true');
    expect(lastOpacity()).toBe(0.42);
    row.click();
    expect(onPress).not.toHaveBeenCalled();
  } finally { await unmount(); }
});

const source = ts.createSourceFile('MessageRenderer.tsx', readFileSync(
  resolve(process.cwd(), 'src/session/MessageRenderer.tsx'), 'utf8',
), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const renderer = source.statements.find((node): node is ts.FunctionDeclaration => (
  ts.isFunctionDeclaration(node) && node.name?.text === 'MessageRenderer'
));
const rendererStatements = renderer?.body?.statements ?? [];

it('parses MessageRenderer.tsx cleanly, so the extracted cue is the shipped code', () => {
  const diagnostics = (source as unknown as { parseDiagnostics: ts.DiagnosticWithLocation[] }).parseDiagnostics;
  if (diagnostics.length > 0) {
    throw new Error(`MessageRenderer.tsx does not parse: ${ts.flattenDiagnosticMessageText(diagnostics[0].messageText, ' ')}`);
  }
});

const rendererVariables = (name: string) => rendererStatements.find((node): node is ts.VariableStatement => (
  ts.isVariableStatement(node) && node.declarationList.declarations.some(declaration => (
    ts.isIdentifier(declaration.name) && declaration.name.text === name
  ))
));
const headerCode = ts.transpileModule([
  rendererVariables('jumpLocatingLabel')?.getText(source) ?? 'const jumpLocatingLabel = null;',
  rendererVariables('listHeaderElement')?.getText(source) ?? 'const listHeaderElement = null;',
  'return { jumpLocatingLabel, listHeaderElement };',
].join('\n'), {
  compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
}).outputText;

async function renderHeader({ jumpLocating, visible, loading }: { jumpLocating?: boolean; visible: boolean; loading: boolean }) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const rows: ComponentProps<typeof MessageListActionButton>[] = [];
  const Row = (props: ComponentProps<typeof MessageListActionButton>) => {
    rows.push(props);
    return createElement('div', null, props.children);
  };
  const handleLoadEarlierPress = vi.fn();
  const header = new Function('useMemo', 'React', 'MessageListActionButton', 'Text', 'View', 't', 'conversationHeader',
    'processLeadingSpace', 'styles', 'loadEarlierAction', 'jumpLocating', 'handleLoadEarlierPress', headerCode)(
    (factory: () => unknown) => factory(), { createElement, Fragment }, Row,
    ({ children }: { children?: ReactNode }) => createElement('span', null, children), () => null,
    (key: string) => key,
    null, null, { loadEarlierButton: 'button', loadEarlierText: 'text' },
    { accessibilityLabel: '加载更早消息', disabled: loading, label: loading ? '加载中' : '加载更早消息', visible },
    jumpLocating, handleLoadEarlierPress,
  );
  const root = createRoot(document.createElement('div'));
  try { await act(async () => root.render(header.listHeaderElement)); } finally { await act(async () => root.unmount()); }
  return { rows, handleLoadEarlierPress, text: rows.map(row => (row.children as ReactElement<{ children?: ReactNode }>).props.children) };
}

it('shows the locating cue in the existing top row even when there is nothing to load, without making it pressable', async () => {
  const { rows, text } = await renderHeader({ jumpLocating: true, visible: false, loading: false });
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    accessibilityLabel: 'session.questions.locating', busy: true, disabled: false, onPress: undefined,
    testID: 'message.loadEarlierButton',
  });
  expect(text).toEqual(['session.questions.locating']);
});

it('keeps the top row pressable while it shows the locating cue', async () => {
  const { rows, text, handleLoadEarlierPress } = await renderHeader({ jumpLocating: true, visible: true, loading: false });
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    accessibilityLabel: 'session.questions.locating', busy: true, disabled: false, onPress: handleLoadEarlierPress,
  });
  expect(text).toEqual(['session.questions.locating']);
});

it('still follows the load-earlier state for disabled while locating', async () => {
  const { rows, text, handleLoadEarlierPress } = await renderHeader({ jumpLocating: true, visible: true, loading: true });
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    accessibilityLabel: 'session.questions.locating', busy: true, disabled: true, onPress: handleLoadEarlierPress,
  });
  expect(text).toEqual(['session.questions.locating']);
});

it('renders the load-earlier row exactly as before when nothing is being located', async () => {
  const idle = await renderHeader({ visible: true, loading: true });
  expect(idle.rows).toHaveLength(1);
  expect(idle.rows[0]).toMatchObject({
    accessibilityLabel: '加载更早消息', busy: false, disabled: true, onPress: idle.handleLoadEarlierPress,
  });
  expect(idle.text).toEqual(['加载中']);
  const ready = await renderHeader({ jumpLocating: false, visible: true, loading: false });
  expect(ready.rows[0]).toMatchObject({
    accessibilityLabel: '加载更早消息', busy: false, disabled: false, onPress: ready.handleLoadEarlierPress,
  });
  expect(ready.text).toEqual(['加载更早消息']);
  expect((await renderHeader({ jumpLocating: false, visible: false, loading: false })).rows).toHaveLength(0);
});

it('announces the locating label once per locating period, on iOS only', () => {
  const effect = rendererStatements.flatMap((node) => {
    if (!ts.isExpressionStatement(node) || !ts.isCallExpression(node.expression)) return [];
    const call = node.expression;
    return call.expression.getText(source) === 'useEffect'
      && call.arguments[0]?.getText(source).includes('announceForAccessibilityWithOptions') ? [call] : [];
  })[0];
  if (!effect) throw new Error('MessageRenderer no longer announces the locating label');
  const code = ts.transpileModule(effect.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const run = (label: string | null, os: string) => {
    const dependencies: unknown[] = [];
    const useEffect = (callback: () => void, deps: unknown[]) => { dependencies.push(deps); callback(); };
    new Function('useEffect', 'jumpLocatingLabel', 'Platform', 'AccessibilityInfo', code)(
      useEffect, label, { OS: os }, { announceForAccessibilityWithOptions: native.announce },
    );
    return dependencies[0];
  };
  expect(run(null, 'ios')).toEqual([null]);
  expect(native.announce).not.toHaveBeenCalled();
  expect(run('正在定位…', 'ios')).toEqual(['正在定位…']);
  expect(native.announce).toHaveBeenCalledExactlyOnceWith('正在定位…', { queue: true });
  native.announce.mockClear();
  expect(run('Locating…', 'android')).toEqual(['Locating…']);
  expect(native.announce).not.toHaveBeenCalled();
});

const cueStatement = rendererVariables('jumpLocatingCue');
const cueCode = cueStatement ? ts.transpileModule([
  rendererVariables('jumpLocatingLabel')?.getText(source) ?? 'const jumpLocatingLabel = null;',
  cueStatement.getText(source),
  'return { jumpLocatingLabel, jumpLocatingCue };',
].join('\n'), {
  compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
}).outputText : null;
type CueViewProps = {
  accessibilityElementsHidden?: boolean; importantForAccessibility?: string; pointerEvents?: string; style?: unknown; testID?: string;
};

async function renderCue({ jumpLocating, topOverlayHeight }: { jumpLocating?: boolean; topOverlayHeight: number }) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  if (!cueCode) throw new Error('MessageRenderer no longer renders the in-viewport locating cue');
  const views: CueViewProps[] = [];
  const texts: string[] = [];
  const View = (props: CueViewProps & { children?: ReactNode }) => {
    views.push(props);
    return createElement('div', null, props.children);
  };
  const Text = ({ children }: { children?: ReactNode }) => {
    texts.push(String(children));
    return createElement('span', null, children);
  };
  const spacing = { sm: 4 };
  const styles = { jumpLocatingCue: 'cue', jumpLocatingPill: 'pill', loadEarlierButton: 'button', loadEarlierText: 'text' };
  const cue = new Function('React', 'View', 'Text', 'styles', 'spacing', 'topOverlayHeight', 't', 'jumpLocating', cueCode)(
    { createElement, Fragment }, View, Text, styles, spacing, topOverlayHeight, (key: string) => key, jumpLocating,
  ).jumpLocatingCue;
  const root = createRoot(document.createElement('div'));
  try { await act(async () => root.render(createElement('div', null, cue))); } finally { await act(async () => root.unmount()); }
  return { views, texts };
}

let listContainer: ts.JsxElement | undefined;
const findListContainer = (node: ts.Node) => {
  if (listContainer) return;
  if (ts.isJsxElement(node) && node.openingElement.tagName.getText(source) === 'View'
    && node.openingElement.attributes.properties.some(attribute => ts.isJsxAttribute(attribute)
      && attribute.name.getText(source) === 'style'
      && attribute.initializer && ts.isJsxExpression(attribute.initializer)
      && attribute.initializer.expression?.getText(source) === 'styles.messageList')) {
    listContainer = node;
    return;
  }
  ts.forEachChild(node, findListContainer);
};
ts.forEachChild(source, findListContainer);
const containerCode = listContainer ? ts.transpileModule(listContainer.getText(source), {
  compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
}).outputText : null;

async function renderListContainer(cue: ReactElement) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  if (!listContainer || !containerCode) throw new Error('MessageRenderer no longer renders the message list container');
  const free = new Set<string>();
  const collect = (node: ts.Node) => {
    const parent = node.parent;
    const named = parent && (ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent)
      || ts.isJsxAttribute(parent) || ts.isParameter(parent)) && parent.name === node;
    if (ts.isIdentifier(node) && !named) free.add(node.text);
    ts.forEachChild(node, collect);
  };
  collect(listContainer);
  const stub: unknown = new Proxy(function () {}, {
    get: (_target, key) => (typeof key === 'symbol' || ['valueOf', 'toString', 'toJSON'].includes(String(key))) ? () => 0 : stub,
    apply: () => stub,
  });
  const views: { children?: unknown }[] = [];
  const View = (props: { children?: unknown }) => { views.push(props); return createElement('div', null); };
  const LegendList = () => null;
  const header = createElement('header');
  const explicit: Record<string, unknown> = {
    React: { createElement, Fragment }, View, LegendList, StyleSheet: { absoluteFill: {} },
    styles: new Proxy({}, { get: () => ({}) }), listRevealed: true, historyViewportKey: 'key',
    jumpLocatingCue: cue, listHeaderElement: header,
  };
  const names = [...free].filter(name => name !== 'undefined');
  const element = new Function(...names, 'React', `return (${containerCode.replace(/^"use strict";\s*/, '').replace(/;\s*$/, '')});`)(
    ...names.map(name => (Object.prototype.hasOwnProperty.call(explicit, name) ? explicit[name] : stub)), explicit.React,
  );
  const root = createRoot(document.createElement('div'));
  try { await act(async () => root.render(element)); } finally { await act(async () => root.unmount()); }
  return { views, LegendList, header };
}

it('mounts the locating cue inside the list container, beside the list, whatever the scroll position', async () => {
  const cue = createElement('cue');
  const { views, LegendList, header } = await renderListContainer(cue);
  expect(views).toHaveLength(1);
  const children = views[0].children as ReactElement<Record<string, unknown>>[];
  expect(children).toHaveLength(3);
  expect(children[1]).toBeNull();
  expect(children[0].type).toBe(LegendList);
  expect(children[0].props.ListHeaderComponent).toBe(header);
  expect(Object.values(children[0].props)).not.toContain(cue);
  expect(children[2]).toBe(cue);
});

it('shows the locating cue floating over the list, transparent to touches and hidden from the screen reader', async () => {
  const { views, texts } = await renderCue({ jumpLocating: true, topOverlayHeight: 60 });
  expect(views).toHaveLength(2);
  expect(views[0]).toMatchObject({
    testID: 'message.jumpLocatingCue', pointerEvents: 'none',
    accessibilityElementsHidden: true, importantForAccessibility: 'no-hide-descendants',
  });
  expect(views[0].style).toEqual(['cue', { top: 64 }]);
  expect(views[1].style).toEqual(['button', 'pill']);
  expect(texts).toEqual(['session.questions.locating']);
  expect((await renderCue({ jumpLocating: true, topOverlayHeight: 0 })).views[0].style).toEqual(['cue', { top: 4 }]);
});

it('renders no floating cue while nothing is being located', async () => {
  expect((await renderCue({ jumpLocating: false, topOverlayHeight: 60 })).views).toHaveLength(0);
  expect((await renderCue({ topOverlayHeight: 60 })).views).toHaveLength(0);
});

const makeStylesStatement = source.statements.find((node): node is ts.VariableStatement => (
  ts.isVariableStatement(node) && node.declarationList.declarations.some(declaration => (
    ts.isIdentifier(declaration.name) && declaration.name.text === 'makeStyles'
  ))
));
const makeStylesBody = makeStylesStatement?.declarationList.declarations[0].initializer;
const sheetLiteral = makeStylesBody && ts.isArrowFunction(makeStylesBody) && ts.isCallExpression(makeStylesBody.body)
  && makeStylesBody.body.arguments[0] && ts.isObjectLiteralExpression(makeStylesBody.body.arguments[0])
  ? makeStylesBody.body.arguments[0]
  : undefined;
const styleOf = (name: string) => {
  const property = sheetLiteral?.properties.find((node): node is ts.PropertyAssignment => (
    ts.isPropertyAssignment(node) && node.name.getText(source) === name
  ));
  const literal = property?.initializer.getText(source);
  if (!literal) throw new Error(`MessageRenderer no longer defines styles.${name}`);
  return new Function('colors', 'StyleSheet', `return (${literal});`)(
    new Proxy({}, { get: (_target, key) => `token:${String(key)}` }), { hairlineWidth: 0.5 },
  );
};

it('positions the floating cue absolutely and paints it with theme tokens only', () => {
  expect(styleOf('jumpLocatingCue')).toEqual({ alignItems: 'center', left: 0, position: 'absolute', right: 0 });
  expect(styleOf('jumpLocatingPill')).toEqual({
    backgroundColor: 'token:surfaceElevated', borderColor: 'token:border', borderWidth: 0.5,
  });
});
