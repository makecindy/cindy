import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { keyboardControlRegion, type ReservedRegion } from '@/platform/windowGeometry';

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
function style(node: ts.JsxElement, bindings: Record<string, unknown>) {
  const attribute = node.openingElement.attributes.properties.find(prop =>
    ts.isJsxAttribute(prop) && prop.name.getText(source) === 'style') as ts.JsxAttribute;
  const expression = (attribute.initializer as ts.JsxExpression).expression!;
  const value = new Function(...Object.keys(bindings), `return (${expression.getText(source)});`)(...Object.values(bindings));
  return Object.assign({}, ...value.filter(Boolean));
}

it('clips the input and held card at the selected region while measuring only the bottom content', () => {
  const viewport = element('session.bottomViewport');
  const layer = element('session.bottomLayer');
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
      adaptiveWindow: geometry, composerRegion: region, paneLayout: { detail: { x: 0, width: 800 } },
      windowDimensions: geometry, insets: geometry.insets, styles: {}, nativeComposerFrameAvailable: true, androidFrostedComposer: false,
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
      platform = 'ios',
    } = options;
    const Platform = { OS: platform };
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
  const inlineFeedback = { companionInlineInteraction: true, inlineFeedbackInteraction: true };
  expect(contentInset(96, { ...inlineFeedback, platform: 'ios' })).toBe(96);
  expect(contentInset(96, {
    ...inlineFeedback,
    platform: 'ios',
    nativeComposerFrameAvailable: false,
  })).toBeUndefined();
  expect(contentInset(96, {
    ...inlineFeedback,
    platform: 'android',
    nativeComposerFrameAvailable: false,
  })).toBe(108);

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
