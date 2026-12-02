import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement, type ReactNode } from 'react';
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
let inboxFilteredSource = '';
let inboxFooterSource = '';
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'displayedHome' && node.initializer) {
    displaySource = node.initializer.getText(source);
  }
  if (ts.isJsxAttribute(node) && node.name.getText(source) === 'ListEmptyComponent'
    && node.initializer && ts.isJsxExpression(node.initializer) && node.initializer.expression) {
    expression = node.initializer.expression.getText(source);
  }
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'inboxContentFiltered' && node.initializer) {
    inboxFilteredSource = node.initializer.getText(source);
  }
  if (ts.isJsxAttribute(node) && node.name.getText(source) === 'renderSectionFooter'
    && node.initializer && ts.isJsxExpression(node.initializer) && node.initializer.expression) {
    inboxFooterSource = node.initializer.expression.getText(source);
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

it.each([
  ['', 'idle', true, ''],
  ['needle', 'ready', true, '<p>no matching tasks</p>'],
  ['needle', 'searching', true, '<p>loading</p>'],
  ['', 'idle', false, '<p>no matching tasks</p>'],
  ['', 'idle', false, '', true],
].flatMap(row => ['tasks', 'inbox'].map(mode => [mode, ...row] as const)))('renders mode=%s query=%s status=%s with pinned=%s', (taskListMode, searchQuery, status, pinned, expected, deviceSections) => {
  // The presentation is now selected before content filtering. Give the other mode the
  // opposite pin state to keep catching leaks from the ordinary list into the inbox.
  const filteredHome = new Function('taskListMode', 'home', 'inboxHome', 'return ' + displaySource)(
    taskListMode, { pinned: (taskListMode === 'tasks' ? pinned : !pinned) ? [{}] : [] },
    { pinned: (taskListMode === 'inbox' ? pinned : !pinned) ? [{}] : [] },
  );
  const bindings = {
    createElement, shouldReplaceListWithSearchResults, searchQuery, indexedSearch: { status }, filterWithoutQuery: false,
    sharedRows: [], initialHomeLoading: status === 'searching', taskSuggestionsPending: false,
    filteredHome, hasDeviceSections: deviceSections === true, showRemoteGuide: false,
    contentFilterCount: 0, taskSuggestionsMode: null, initialHomeError: false,
    emptyStateTitle: 'no matching tasks', emptyStateCopy: 'adjust search',
    spacing: { xxl: 32 }, windowLayout: { emptyMinHeight: 100, emptyPadding: 16 },
    MainWindowEmptyState: Empty, HomeInitialLoadingState: Loading,
  };
  const result = new Function(...Object.keys(bindings), `${compiled}\nreturn result;`)(...Object.values(bindings));
  expect(renderToStaticMarkup(result ?? null)).toBe(expected);
});

// #4605 / unit: execute Home's production inbox footer and filter decision.
// Main's cleared state must not claim success when an empty-query search filter
// merely hides Pending; existing search and celebration tests do not render this combination.
// Minimal input: one active search filter, no query and zero visible pending rows.
// Single-file validation: 2.80s.
it.each([
  [0, '<p>all cleared</p>'],
  [1, '<div><p>no matching tasks</p></div>'],
])('shows the correct inbox empty state with %i search filters', (searchFilters, expected) => {
  if (!inboxFilteredSource || !inboxFooterSource) throw new Error('Missing Home inbox footer');
  const searchQuery = '';
  const indexedSearch = { activeFilterCount: searchFilters };
  const inboxContentFiltered = new Function('contentFilterCount', 'searchQuery', 'indexedSearch',
    'normalizedSearchQuery', `return (${inboxFilteredSource});`)(0, searchQuery, indexedSearch, '');
  const footer = ts.transpileModule(`const result = ${inboxFooterSource};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, jsxFactory: 'createElement' },
  }).outputText;
  const bindings = {
    createElement, inboxContentFiltered, inboxCollapsed: new Set(), initialHomeLoading: false,
    inboxClearedMood: 'rest', styles: {}, t: () => 'no matching tasks',
    View: ({ children }: { children: ReactNode }) => createElement('div', null, children),
    Text: ({ children }: { children: ReactNode }) => createElement('p', null, children),
    TaskInboxClearedState: () => createElement('p', null, 'all cleared'),
  };
  const renderFooter = new Function(...Object.keys(bindings), `${footer}\nreturn result;`)(...Object.values(bindings));
  const result = renderFooter({ section: { key: 'inbox-inbox', count: 0 } });
  expect(renderToStaticMarkup(result)).toBe(expected);
});
