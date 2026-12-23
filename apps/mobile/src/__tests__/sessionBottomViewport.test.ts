import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { keyboardControlRegion, type ReservedRegion, type WindowGeometry } from '@/platform/windowGeometry';
import * as pane from '@/session/sessionPaneLayout';

const source = ts.createSourceFile('session.tsx', readFileSync(
  resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8',
), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function element(id: string) {
  let result: ts.JsxElement | undefined;
  function visit(node: ts.Node) {
    if (ts.isJsxElement(node) && node.openingElement.attributes.properties.some(prop =>
      ts.isJsxAttribute(prop) && prop.name.getText(source) === 'testID'
      && prop.initializer && ts.isStringLiteral(prop.initializer) && prop.initializer.text === id)) result = node;
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (!result) throw new Error(`Missing ${id}`);
  return result;
}
function attributeValue(node: ts.JsxElement, name: string, bindings: Record<string, unknown>) {
  const attribute = node.openingElement.attributes.properties.find(prop =>
    ts.isJsxAttribute(prop) && prop.name.getText(source) === name) as ts.JsxAttribute;
  const expression = (attribute.initializer as ts.JsxExpression).expression!;
  return new Function(...Object.keys(bindings), `return (${expression.getText(source)});`)(...Object.values(bindings));
}
function style(node: ts.JsxElement, bindings: Record<string, unknown>) {
  const value = attributeValue(node, 'style', bindings);
  return Object.assign({}, ...value.filter(Boolean));
}

function composerHost(os: 'android' | 'ios') {
  const screen = source.statements.find((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === 'SessionScreenContent');
  if (!screen?.body) throw new Error('Missing session screen');
  const declarations = screen.body.statements.filter(ts.isVariableStatement).flatMap(node => node.declarationList.declarations)
    .filter(node => /\b(setKeyboardAreaHeight|handleKeyboardAreaLayout|androidFrostedComposer|composerRegion)\b/
      .test(node.name.getText(source)));
  const names = declarations.flatMap(({ name }) => ts.isIdentifier(name) ? [name.text]
    : name.elements.flatMap(item => ts.isBindingElement(item) ? [item.name.getText(source)] : []));
  const body = ts.transpileModule(declarations.map(node => `const ${node.getText(source)};`).join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const render = new Function('pane', 'keyboardControlRegion', 'Platform', 'adaptiveWindow', 'keyboardState', 'useState', `
    const { sessionComposerViewport } = pane, companionChat = false, useCallback = fn => fn;
    ${body}
    return { ${names.join(',')} };
  `);
  let height: number | null = null;
  const useState = () => [height, (update: (current: number | null) => number) => { height = update(height); }];
  return (geometry: WindowGeometry, keyboard: number, measured: number | null = null) => {
    const read = () => render(pane, keyboardControlRegion, { OS: os }, geometry, { height: keyboard }, useState);
    if (measured !== null) read().handleKeyboardAreaLayout({ nativeEvent: { layout: { height: measured } } });
    return read();
  };
}

it('clips the input and held card at the selected region while measuring only the bottom content', () => {
  const viewport = element('session.bottomViewport');
  const layer = element('session.bottomLayer');
  const ios = composerHost('ios');
  const regions: ReservedRegion[][] = [
    [{ kind: 'division', x: 0, y: 380, width: 800, height: 20 }],
    [{ kind: 'division', x: 390, y: 0, width: 20, height: 800 }],
    [{ kind: 'occlusion', x: 0, y: 650, width: 800, height: 80 }],
  ];
  for (const reserved of regions) for (const keyboardHeight of [0, 450]) {
    const geometry = { width: 800, height: 800, insets: { top: 24, bottom: 16, left: 0, right: 0 },
      regions: reserved, regularWidth: true, regularHeight: true, barEdge: 'none' as const, reservedRegionsSupported: true };
    const region = keyboardControlRegion(geometry, keyboardHeight);
    const bindings = { StyleSheet: { absoluteFill: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 } },
      adaptiveWindow: geometry, paneLayout: { detail: { x: 0, width: 800 } },
      ...ios(geometry, keyboardHeight),
      windowDimensions: geometry, insets: geometry.insets, styles: {}, nativeComposerFrameAvailable: true,
      sessionOperationLayout: { composerSlot: 'editable' }, shareSelectionActive: false, pendingInteractionDock: false,
      nativeShellLayout: { keyboardBottomInset: Math.max(0, keyboardHeight - 16) } };
    const clip = style(viewport, bindings);
    const input = style(layer, bindings);
    expect(clip).toMatchObject({ position: 'absolute', overflow: 'hidden', top: region.y, left: region.x,
      right: 800 - region.x - region.width, bottom: 800 - region.y - region.height });
    expect(input.overflow).toBe('visible');
    expect(input.maxHeight).toBe(region.height);
    expect(input.bottom).toBe(-geometry.insets.bottom);
    const pinned = style(layer, { ...bindings, pendingInteractionDock: true, pinPermissionActions: true,
      sessionOperationLayout: { composerSlot: 'pending-interaction' }, topChromeHeight: 92, spacing: { sm: 8 } });
    expect(pinned.maxHeight).toBe(Math.max(0, region.height - Math.max(0, 100 - region.y)));
  }
});

it('keeps folded Android controls inside both the selected pane and its keyboard-resized host', () => {
  const viewport = element('session.bottomViewport');
  const host = ts.findAncestor(viewport, (node): node is ts.JsxElement =>
    ts.isJsxElement(node) && node.openingElement.tagName.getText(source) === 'SessionChromeLayer');
  if (!host) throw new Error('Missing composer host');
  const vertical: ReservedRegion = { kind: 'division', x: 390, y: 0, width: 20, height: 800 };
  const horizontal: ReservedRegion = { kind: 'division', x: 0, y: 380, width: 800, height: 20 };
  const android = composerHost('android');
  const edges = (fold: ReservedRegion | null, keyboard: number, measured: number | null, height = 800) => {
    const geometry = { width: 800, height, insets: { top: 24, bottom: 16, left: 0, right: 0 },
      regions: fold ? [fold] : [], regularWidth: true, regularHeight: true, barEdge: 'none' as const, reservedRegionsSupported: true };
    const bindings = {
      StyleSheet: { absoluteFill: { position: 'absolute', top: 0, bottom: 0, left: 0, right: 0 } },
      adaptiveWindow: geometry, windowDimensions: geometry, paneLayout: pane.sessionPaneLayout(geometry),
      ...android(geometry, keyboard, measured),
    };
    const bounds = style(viewport, bindings);
    return [bounds.top, attributeValue(host, 'height', bindings) - bounds.bottom];
  };
  expect.soft(edges(vertical, 300, null)).toEqual([24, 500]);
  expect.soft(edges(vertical, 300, 0.49)).toEqual([24, 500]);
  expect.soft(edges(vertical, 300, 499.4)).toEqual([24, 499]);
  expect.soft(edges(vertical, 300, 499.6)).toEqual([24, 500]);
  expect.soft(edges(vertical, 300, null, 640)).toEqual([24, 340]);
  expect.soft(edges(vertical, 300, 340, 640)).toEqual([24, 340]);
  expect.soft(edges(horizontal, 0, null)).toEqual([24, 340]);
  expect.soft(edges(horizontal, 0, 800)).toEqual([400, 784]);
  expect.soft(edges(horizontal, 0, 350)).toEqual([24, 350]);
  expect.soft(edges(horizontal, 450, 350)).toEqual([24, 350]);
  expect.soft(edges(horizontal, 450, 800)).toEqual([24, 350]);
  expect.soft(edges(horizontal, 0, 800)).toEqual([400, 784]);
  expect.soft(edges(horizontal, 200, 600)).toEqual([400, 600]);
  expect.soft(edges(horizontal, 300, 500)).toEqual([24, 380]);
  expect.soft(edges(null, 300, 500)).toEqual([0, 500]);
});

it('keeps the newest row above the measured phone composer, including expanded input and safe area', async () => {
  const {
    mobileMessageListBottomPadding,
    mobileMessageListEndOffset,
    resolveSessionContentBottomInset,
  } = await import('@/session/messageScroll');
  let inset: ts.Expression | undefined;
  function visit(node: ts.Node) {
    if (ts.isJsxAttribute(node) && node.name.getText(source) === 'contentBottomInset') {
      inset = (node.initializer as ts.JsxExpression).expression;
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (!inset) throw new Error('Missing production content bottom inset');
  const contentInset = new Function('resolveSessionContentBottomInset', 'bottomOverlayHeight', 'options = {}', `
    const {
      companionInlineInteraction = false,
      inlineFeedbackInteraction = false,
      shareSelectionActive = false,
      nativeComposerFrameAvailable = true,
      composerSlot = 'editable',
    } = options;
    const sessionOperationLayout = { composerSlot }, spacing = { md: 12 };
    return (${inset!.getText(source)});
  `).bind(null, resolveSessionContentBottomInset);
  for (const keyboard of [0, 310]) for (const composer of [96, 132, 280]) for (const body of [64, 2400, 3000]) {
    const viewport = 844 - keyboard;
    const padding = mobileMessageListBottomPadding(composer, contentInset(composer));
    const height = Math.max(viewport, body + padding);
    const offset = mobileMessageListEndOffset({ contentHeight: height, viewportHeight: viewport, offsetY: 0 });
    const newestRowBottom = height - padding - offset;
    expect(newestRowBottom).toBe(viewport - composer);
    expect(padding).toBe(composer);
  }
  expect(contentInset(0)).toBe(132);
  expect(contentInset(96, { nativeComposerFrameAvailable: false })).toBeUndefined();
  expect(contentInset(96, { shareSelectionActive: true })).toBeUndefined();
  expect(contentInset(96, { companionInlineInteraction: true, inlineFeedbackInteraction: true })).toBe(96);
  expect(contentInset(96, {
    companionInlineInteraction: true,
    inlineFeedbackInteraction: true,
    nativeComposerFrameAvailable: false,
  })).toBeUndefined();

  for (const nativeComposerFrameAvailable of [true, false]) {
    for (const composerSlot of ['editable', 'read-only', 'missing-session'] as const) {
      const inlineWithComposer = {
        companionInlineInteraction: true,
        composerSlot,
        nativeComposerFrameAvailable,
      };
      expect(contentInset(0, inlineWithComposer)).toBe(144);
      expect(contentInset(96, inlineWithComposer)).toBe(108);
      expect(contentInset(280, inlineWithComposer)).toBe(292);
      for (const keyboard of [0, 310]) for (const composer of [96, 132, 280]) for (const body of [64, 760, 2400]) {
        const viewport = 844 - keyboard;
        const padding = mobileMessageListBottomPadding(composer, contentInset(composer, inlineWithComposer));
        const height = Math.max(viewport, body + padding);
        const offset = mobileMessageListEndOffset({ contentHeight: height, viewportHeight: viewport, offsetY: 0 });
        const cardBottom = height - padding - offset;
        expect(cardBottom).toBe(viewport - composer - 12);
        expect(padding).toBe(composer + 12);
      }
    }
    expect(contentInset(96, {
      companionInlineInteraction: true,
      composerSlot: 'pending-interaction',
      nativeComposerFrameAvailable,
    })).toBe(12);
  }
});
