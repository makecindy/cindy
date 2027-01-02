import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import { shouldReplaceListWithSearchResults } from '@/session/conversationSearch';

const source = ts.createSourceFile('HomeSurface.tsx', readFileSync(
  resolve(process.cwd(), 'src/session/HomeSurface.tsx'), 'utf8',
), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let expression = '';
let displaySource = '';
let teammatesVisible = '';
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'teammatesSectionVisible' && node.initializer) {
    teammatesVisible = node.initializer.getText(source);
  }
  if (ts.isVariableDeclaration(node) && ['displayedStatus', 'inboxMode'].includes(node.name.getText(source)) && node.initializer) {
    displaySource += `const ${node.getText(source)};\n`;
  }
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'home' && node.initializer
    && ts.isCallExpression(node.initializer) && node.initializer.arguments[0]?.getText(source).includes('buildMobileHomePresentation')) {
    displaySource += `return (${node.initializer.arguments[0].getText(source)})();`;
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

const showTeammates = new Function('displayedStatus', 'searchQuery', 'indexedSearch', 'shouldReplaceListWithSearchResults',
  `return ${teammatesVisible};`);

it.each([
  ['active', '', 'idle', 1, true],
  ['active', '', 'idle', 0, true],
  ['all', '   ', 'ready', 1, true],
  ['active', '', 'searching', 1, true],
  ['active', 'needle', 'searching', 1, false],
  ['all', 'needle', 'ready', 1, false],
  ['active', 'needle', 'ready', 0, true],
  ['archived', '', 'idle', 0, false],
  ['archived', '', 'idle', 1, false],
] as const)('teammates in %s with query=%j status=%s filters=%i are visible=%s', (displayedStatus, searchQuery, status, activeFilterCount, expected) => {
  const indexedSearch = { status, activeFilterCount };
  expect(showTeammates(displayedStatus, searchQuery, indexedSearch, shouldReplaceListWithSearchResults)).toBe(expected);
});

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
  const build = vi.fn(() => ({ pinned: pinned ? [{}] : [] }));
  const filteredHome = new Function('taskListMode', 'statusFilter', 'homeOptions', 'buildMobileHomePresentation', displaySource)(
    taskListMode, 'archived', { searchQuery }, build,
  );
  expect(build).toHaveBeenCalledExactlyOnceWith(taskListMode === 'inbox'
    ? { searchQuery, inboxMode: true, statusFilter: 'all' }
    : { searchQuery, inboxMode: false, statusFilter: 'archived' });
  const bindings = {
    createElement, shouldReplaceListWithSearchResults, searchQuery, indexedSearch: { status },
    sharedRows: [], initialHomeLoading: status === 'searching', taskSuggestionsPending: false,
    filteredHome, hasDeviceSections: deviceSections === true, showRemoteGuide: false,
    hideTeammatesEmptyState: deduped === true,
    nestedTaskKeys: new Set(nestedKeys),
    contentFilterCount: 0, taskSuggestionsMode: null, initialHomeError: false,
    emptyStateTitle: 'no matching tasks', emptyStateCopy: 'adjust search', appNotRunningCopy: null,
    spacing: { xxl: 32 }, windowLayout: { emptyMinHeight: 100, emptyPadding: 16 },
    MainWindowEmptyState: Empty, HomeInitialLoadingState: Loading,
  };
  const result = new Function(...Object.keys(bindings), `${compiled}\nreturn result;`)(...Object.values(bindings));
  expect(renderToStaticMarkup(result ?? null)).toBe(expected);
});
