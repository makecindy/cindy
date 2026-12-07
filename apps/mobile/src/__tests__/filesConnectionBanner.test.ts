import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as React from 'react';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import {
  isBlockingConnectionIssue,
  resolveConnectionBannerVisibility,
  resolveVisibleConnectionError,
} from '@/components/connectionBannerVisibility';
import { shouldShowCachedHistoryNotice } from '@/session/sessionEmptyState';

// Exercise the real page expressions and banner eligibility function; native paint is irrelevant.
const page = ts.createSourceFile('files.tsx', readFileSync(resolve(process.cwd(), 'app/files/[sessionId].tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const banner = ts.createSourceFile('banner.tsx', readFileSync(resolve(process.cwd(), 'src/components/ConnectionBanner.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const hook = banner.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'useShowConnectionBanner');
if (!hook) throw new Error('Missing production banner eligibility function');
const hookCode = ts.transpileModule(hook.getText(banner).replace(/^export /, ''), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
// This expression fixture has no native network; live network transitions are
// exercised through the real component in connectionBannerRecovery.test.tsx.
const useShowConnectionBanner = new Function(
  'isBlockingConnectionIssue',
  'resolveConnectionBannerVisibility',
  'resolveVisibleConnectionError',
  'useLocalNetworkStatus',
  hookCode + '\nreturn useShowConnectionBanner;',
)(isBlockingConnectionIssue, resolveConnectionBannerVisibility, resolveVisibleConnectionError, () => 'unknown');
let visibility: ts.Expression | undefined, cachedNotice: ts.Expression | undefined, render: ts.Expression | undefined, footer: ts.Expression | undefined;
let nameHeader: ts.Expression | undefined, cancelSearch: ts.Expression | undefined;
const errorExpressions = new Map<string, ts.Expression>();
let contentEffect: ts.Expression | undefined, contentHint: ts.Expression | undefined, nameHint: ts.Expression | undefined;
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
    && ['visibleDirectoryError', 'visibleSearchError', 'bannerError'].includes(node.name.text)) {
    errorExpressions.set(node.name.text, node.initializer);
  }
  if (ts.isVariableDeclaration(node) && node.name.getText(page) === 'showConnectionBanner') visibility = node.initializer;
  if (ts.isVariableDeclaration(node) && node.name.getText(page) === 'showCachedHistoryNotice') cachedNotice = node.initializer;
  if (ts.isJsxExpression(node) && node.expression && ts.isConditionalExpression(node.expression) && node.expression.whenTrue.getText(page).includes('<ConnectionBanner')) render = node.expression;
  if (ts.isJsxExpression(node) && node.expression?.getText(page).includes("t('files.browser.footerOnline')")) footer = node.expression;
  if (ts.isCallExpression(node) && node.expression.getText(page) === 'useFocusEffect'
    && node.getText(page).includes('maker.fileBrowser.searchCollect(')) contentEffect = node;
  if (ts.isJsxAttribute(node) && node.name.getText(page) === 'onCancel'
    && ts.isJsxSelfClosingElement(node.parent.parent) && node.parent.parent.tagName.getText(page) === 'SearchHeader'
    && node.initializer && ts.isJsxExpression(node.initializer)) cancelSearch = node.initializer.expression;
  if (ts.isJsxAttribute(node) && node.name.getText(page) === 'ListEmptyComponent' && node.initializer && ts.isJsxExpression(node.initializer)) {
    if (node.initializer.getText(page).includes('testID="files.contentSearchHint"')) contentHint = node.initializer.expression;
    if (node.initializer.getText(page).includes('testID="files.searchHint"')) nameHint = node.initializer.expression;
  }
  if (ts.isJsxAttribute(node) && node.name.getText(page) === 'ListHeaderComponent'
    && node.initializer && ts.isJsxExpression(node.initializer) && node.initializer.getText(page).includes('files.browser.partialNameSearch')) {
    nameHeader = node.initializer.expression;
  }
  ts.forEachChild(node, visit);
}
visit(page);
function evaluate(expression: ts.Expression | undefined, bindings: Record<string, unknown>) {
  if (!expression) throw new Error('Missing production file-page expression');
  const code = ts.transpileModule('const result = ' + expression.getText(page) + ';', { compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(bindings), code + '\nreturn result;')(...Object.values(bindings));
}

describe('mobile files page connection banner noise budget', () => {
  it.each([
    ['online', null, null, false, true, false],
    ['online', 'request failed', null, false, true, true],
    ['online', '[INVOKE_TIMEOUT] timed out', null, false, true, false],
    ['online', null, null, true, true, false],
    ['online', null, null, false, false, true],
    ['stopped', null, { kind: 'auth-failed' }, false, true, true],
    ['stopped', null, { kind: 'device-removed' }, false, true, true],
    ['stopped', null, { kind: 'version-mismatch' }, false, true, true],
    ['stopped', null, { kind: 'too-many-connections' }, false, true, true],
    ['stopped', null, { kind: 'replaced' }, false, true, false],
    ['stopped', null, null, false, true, false],
    ['connecting', null, null, false, false, false],
  ])('renders degraded-link feedback for %s/error=%s/issue=%s/unresponsive=%s/available=%s', (status, error, connectionIssue, deviceUnresponsive, available, expected) => {
    const showConnectionBanner = evaluate(visibility, { useShowConnectionBanner, status, bannerError: error, connectionIssue, deviceUnresponsive });
    const showCachedHistoryNotice = evaluate(cachedNotice, {
      localNetworkStatus: 'available',
      shouldShowCachedHistoryNotice,
      status,
      getPresenceAvailability: () => available,
      deviceId: 'mac',
    });
    const loadDirectory = vi.fn();
    const element = evaluate(render, {
      React, ConnectionBanner: 'connection-banner', showConnectionBanner, showCachedHistoryNotice,
      status, error, bannerError: error, visibleDirectoryError: error, visibleSearchError: null, connectionIssue, deviceUnresponsive, lastSyncedAt: null, loading: false, loadDirectory,
    });
    expect(element !== null).toBe(expected);
    if (element) {
      expect(element.props).toMatchObject({
        cachedOnly: showCachedHistoryNotice,
        density: 'compact', variant: 'inline', status, error, issue: connectionIssue, deviceUnresponsive,
      });
      element.props.onSync();
      expect(loadDirectory).toHaveBeenCalledOnce();
    }
  });
  it.each([
    ['[INVOKE_TIMEOUT] timed out', 'search failed', 'search'],
    ['directory failed', 'directory failed', 'directory'],
  ])('routes retry correctly when search fails after %s', (error, expectedError, expectedRetry) => {
    const status = 'online';
    const deviceUnresponsive = false;
    const bindings = { error, resolveVisibleConnectionError, deviceUnresponsive, searchOpen: true, searchReady: true, searchError: 'search failed' };
    const visibleDirectoryError = errorExpressions.has('visibleDirectoryError')
      ? evaluate(errorExpressions.get('visibleDirectoryError'), bindings) : error;
    const visibleSearchError = evaluate(errorExpressions.get('visibleSearchError'), bindings);
    const bannerError = evaluate(errorExpressions.get('bannerError'), { error, visibleDirectoryError, visibleSearchError });
    const connectionIssue = null;
    const showConnectionBanner = evaluate(visibility, { useShowConnectionBanner, status, bannerError, connectionIssue, deviceUnresponsive });
    const loadDirectory = vi.fn();
    const setSearchRetry = vi.fn();
    const element = evaluate(render, {
      React, ConnectionBanner: 'connection-banner', showConnectionBanner, showCachedHistoryNotice: false,
      status, error, bannerError, visibleDirectoryError, visibleSearchError, connectionIssue, deviceUnresponsive,
      lastSyncedAt: null, loading: false, loadDirectory, setSearchRetry,
    });
    expect(element?.props.error).toBe(expectedError);
    element.props.onSync();
    if (expectedRetry === 'search') {
      expect(setSearchRetry).toHaveBeenCalledOnce();
      expect(setSearchRetry.mock.calls[0][0](0)).toBe(1);
    } else expect(setSearchRetry).not.toHaveBeenCalled();
    expect(loadDirectory).toHaveBeenCalledTimes(expectedRetry === 'directory' ? 1 : 0);
  });
  it('keeps the footer realtime-sync hint available independently of the banner', () => {
    const t = (key: string) => key;
    expect(evaluate(footer, { notice: null, status: 'online', t })).toBe('files.browser.footerOnline');
    expect(evaluate(footer, { notice: null, status: 'connecting', t })).toBe('files.browser.footerConnecting');
  });
});

it('does not add a loading or recovery claim when the connection cannot run a search', () => {
  for (const hint of [nameHint, contentHint]) {
    expect(evaluate(hint, {
      React, Text: 'text', styles: {}, t: (key: string) => key, searchQuery: 'needle', searchReady: false,
      currentContent: null, contentResult: undefined, hasFileIndex: false, nameSearchFailed: false,
    })).toBeUndefined();
  }
});

it.each([
  [null, 'files.browser.noNameMatch', undefined],
  ['20,000', 'files.browser.noPartialNameMatch', 'files.browser.partialNameSearch'],
])('shows the search scope for a partial index (%s) with and without matches', (partialIndexSize, emptyKey, headerKey) => {
  const bindings = {
    React, Text: 'text', styles: {}, t: (key: string) => key, searchQuery: 'needle',
    searchReady: true, hasFileIndex: true, nameSearchFailed: false, partialIndexSize,
  };
  expect(evaluate(nameHint, bindings).props.children).toBe(emptyKey);
  expect(evaluate(nameHeader, { ...bindings, searchMatches: ['needle.txt'] })?.props.children).toBe(headerKey);
});

it.each([
  ['INVOKE_TIMEOUT', false],
  ['request failed', true],
])('retries after %s and clears the error when the same search recovers', async (errorMessage, showsFailureBanner) => {
  vi.useFakeTimers();
  try {
    const emptyResult = { matches: [], totalMatches: 0, totalFiles: 0 };
    const searchCollect = vi.fn().mockRejectedValueOnce(new Error(errorMessage)).mockResolvedValueOnce(emptyResult);
    const contentKey = 'search-identity';
    let currentContent: { key: string; result: typeof emptyResult | null } | null = null;
    let cleanup: (() => void) | undefined;
    let previousDeps: unknown[] | undefined;
    const openLink = vi.fn(async () => undefined);
    let searchError: string | null = null;
    const setSearchError = (value: string | null) => { searchError = value; };
    const maker = { fileBrowser: { searchCollect } };
    const setContentSearch = (value: typeof currentContent | ((previous: typeof currentContent) => typeof currentContent)) => {
      currentContent = typeof value === 'function' ? value(currentContent) : value;
    };
    const connect = (connectionEpoch: number) => evaluate(contentEffect, {
      useFocusEffect: (effect: () => (() => void) | undefined) => { cleanup = effect(); },
      useCallback: (effect: () => (() => void) | undefined, deps: unknown[]) => {
        if (previousDeps && deps.every((dep, index) => dep === previousDeps?.[index])) return () => undefined;
        previousDeps = deps;
        return effect;
      },
      connectionEpoch, contentKey, searchReady: true, searchOpen: true, searchMode: 'content', searchQuery: 'needle',
      deviceId: 'mac', workdir: '/project', openLink, maker, setContentSearch, setSearchError, searchRetry: 0,
      withTransientRemoteRetry: (operation: () => Promise<unknown>) => operation(),
      formatRemoteError: (error: Error) => error.message,
    });
    const hint = () => evaluate(contentHint, {
      React, Text: 'text', styles: {}, t: (key: string) => key, searchQuery: 'needle',
      searchReady: true, currentContent, contentResult: currentContent?.result,
    });
    connect(1);
    await vi.advanceTimersByTimeAsync(450);
    expect(searchError).toBe(errorMessage);
    expect(useShowConnectionBanner('online', searchError, null, false)).toBe(showsFailureBanner);
    expect(hint().props.children).toBe('devices.resources.loadFailed');
    cleanup?.();
    connect(2);
    expect(hint().props.children).toBe('files.browser.searchingContent');
    await vi.advanceTimersByTimeAsync(450);
    expect(searchCollect.mock.calls).toEqual([
      ['/project', 'needle', { maxMatches: 200 }], ['/project', 'needle', { maxMatches: 200 }],
    ]);
    expect(hint().props.children).toBe('files.browser.noContentMatch');
    expect(searchError).toBeNull();
    expect(useShowConnectionBanner('online', searchError, null, false)).toBe(false);
    cleanup?.();
  } finally {
    vi.useRealTimers();
  }
});

it('cancels search without dismissing an independent directory failure', () => {
  const setSearchOpen = vi.fn();
  const setSearchError = vi.fn();
  const setError = vi.fn();
  evaluate(cancelSearch, {
    setSearchOpen, setSearchError, setError, setQuery: vi.fn(), setContentSearch: vi.fn(),
  })();
  expect(setSearchOpen).toHaveBeenCalledWith(false);
  expect(setSearchError).toHaveBeenCalledWith(null);
  expect(setError).not.toHaveBeenCalled();
});
