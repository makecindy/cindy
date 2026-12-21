import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { nextMessageSearchIndex } from '@/session/messageSearch';

const source = ts.createSourceFile('screen.tsx', readFileSync('app/sessions/[sessionId].tsx', 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let handlerSource = '';
let dependencies: string[] = [];
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'moveSearchHit'
    && node.initializer && ts.isCallExpression(node.initializer)) {
    handlerSource = node.initializer.arguments[0]?.getText(source) ?? '';
    dependencies = (node.initializer.arguments[1] as ts.ArrayLiteralExpression).elements.map((e) => e.getText(source));
  }
  ts.forEachChild(node, visit);
}
visit(source);
const run = new Function('bindings', ts.transpile(`
  const { direction, searchHits, activeSearchIndex, setActiveSearchIndex, nextMessageSearchIndex, AccessibilityInfo, t } = bindings;
  return (${handlerSource})(direction);
`));

const KEY = 'session.screen.searchHitPosition';
const catalogText = (current: number, total: number) => String(i18n.t(KEY, { current, total }));

function openSearch(hitCount: number, index: number) {
  const state = { index };
  const announce = vi.fn();
  const t = vi.fn((key: string, values: Record<string, number>) => String(i18n.t(key, values)));
  const move = (direction: 'previous' | 'next') => run({
    direction,
    searchHits: { length: hitCount },
    activeSearchIndex: state.index,
    setActiveSearchIndex: (next: number | ((current: number) => number)) => {
      state.index = typeof next === 'function' ? next(state.index) : next;
    },
    nextMessageSearchIndex,
    AccessibilityInfo: { announceForAccessibility: announce },
    t,
  });
  return { state, announce, t, move };
}

it.each([
  ['next', 12, 0, 1],
  ['next', 12, 11, 0],
  ['previous', 12, 5, 4],
  ['previous', 12, 0, 11],
  ['next', 12, -1, 0],
  ['previous', 12, -1, 11],
  ['next', 1, 0, 0],
] as const)('moves "%s" in %i hits from index %i and announces hit %i', (direction, hitCount, index, expectedIndex) => {
  const { state, announce, t, move } = openSearch(hitCount, index);
  move(direction);
  expect(state.index).toBe(expectedIndex);
  expect(announce).toHaveBeenCalledTimes(1);
  expect(t).toHaveBeenCalledTimes(1);
  expect(t).toHaveBeenCalledWith(KEY, { current: expectedIndex + 1, total: hitCount });
  expect(announce.mock.calls[0][0]).toBe(catalogText(expectedIndex + 1, hitCount));
  expect(announce.mock.calls[0][0]).not.toBe(KEY);
});

it('says nothing when there is no hit to move to', () => {
  const { state, announce, t, move } = openSearch(0, -1);
  move('next');
  move('previous');
  expect(state.index).toBe(-1);
  expect(announce).not.toHaveBeenCalled();
  expect(t).not.toHaveBeenCalled();
});

it('keeps the handler bound to the live hit position and translator', () => {
  expect(dependencies).toEqual(expect.arrayContaining(['activeSearchIndex', 'searchHits.length', 't']));
});
