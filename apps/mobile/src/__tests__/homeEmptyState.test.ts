import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { shouldReplaceListWithSearchResults } from '@/session/conversationSearch';

// Unit regression, PR #10674: execute Home's production ListEmptyComponent JSX.
// The search hook tests never render this branch. Minimal failure: an indexed
// search excludes a locally matching pinned task; no-results must remain visible.
// The full Home requires native navigation/store providers; isolate this render
// expression as deviceDetailProjectHeaderLayout does, without copying its JSX.
// Single-file validation: 2.21s; the search+ready+pinned case fails before the fix.
const source = ts.createSourceFile('HomeSurface.tsx', readFileSync(
  resolve(process.cwd(), 'src/session/HomeSurface.tsx'), 'utf8',
), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let expression = '';
let displaySource = '';
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'displayedHome' && node.initializer) {
    displaySource = node.initializer.getText(source);
  }
  if (ts.isJsxAttribute(node) && node.name.getText(source) === 'ListEmptyComponent'
    && node.initializer && ts.isJsxExpression(node.initializer) && node.initializer.expression) {
    expression = node.initializer.expression.getText(source);
  }
  ts.forEachChild(node, visit);
}
visit(source);
if (!expression) throw new Error('Missing Home empty-state render expression');
const compiled = ts.transpileModule(`const result = ${expression};`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, jsxFactory: 'createElement' },
}).outputText;
const Empty = ({ title }: { title: string }) => createElement('p', null, title);
const Loading = () => createElement('p', null, 'loading');

type EmptyStateCase = [
  searchQuery: string,
  status: string,
  pinned: boolean,
  expected: string,
  deviceSections?: boolean,
  deduped?: boolean,
  nestedKeys?: string[],
];
type ModeCase = [mode: 'tasks' | 'inbox', ...EmptyStateCase];

const emptyStateCases: EmptyStateCase[] = [
  ['', 'idle', true, ''],
  ['needle', 'ready', true, '<p>no matching tasks</p>'],
  ['needle', 'searching', true, '<p>loading</p>'],
  ['', 'idle', false, '<p>no matching tasks</p>'],
  ['', 'idle', false, '', true],
];

it.each<ModeCase>([
  ...emptyStateCases.flatMap(row => (['tasks', 'inbox'] as const).map((mode): ModeCase => [mode, ...row])),
  ['tasks', '', 'idle', false, '', false, true, ['partner-task']],
  ['tasks', '', 'idle', false, '<p>no matching tasks</p>', false, true, []],
  ['inbox', '', 'idle', false, '<p>no matching tasks</p>', false, false, ['partner-task']],
])('renders mode=%s query=%s status=%s with pinned=%s, expecting %s', (taskListMode, searchQuery, status, pinned, expected, deviceSections, deduped, nestedKeys) => {
  // The presentation is now selected before content filtering. Give the other mode the
  // opposite pin state to keep catching leaks from the ordinary list into the inbox.
  const filteredHome = new Function('taskListMode', 'home', 'inboxHome', 'return ' + displaySource)(
    taskListMode, { pinned: (taskListMode === 'tasks' ? pinned : !pinned) ? [{}] : [] },
    { pinned: (taskListMode === 'inbox' ? pinned : !pinned) ? [{}] : [] },
  );
  const bindings = {
    createElement, shouldReplaceListWithSearchResults, searchQuery, indexedSearch: { status },
    sharedRows: [], initialHomeLoading: status === 'searching', taskSuggestionsPending: false,
    filteredHome, hasDeviceSections: deviceSections === true, showRemoteGuide: false,
    dedupeTeammateTasksInHome: deduped === true,
    nestedTaskKeys: new Set(nestedKeys),
    contentFilterCount: 0, taskSuggestionsMode: null, initialHomeError: false,
    emptyStateTitle: 'no matching tasks', emptyStateCopy: 'adjust search',
    spacing: { xxl: 32 }, windowLayout: { emptyMinHeight: 100, emptyPadding: 16 },
    MainWindowEmptyState: Empty, HomeInitialLoadingState: Loading,
  };
  const result = new Function(...Object.keys(bindings), `${compiled}\nreturn result;`)(...Object.values(bindings));
  expect(renderToStaticMarkup(result ?? null)).toBe(expected);
});
