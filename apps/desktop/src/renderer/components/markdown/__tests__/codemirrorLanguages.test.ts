import { afterEach, describe, expect, it } from 'vitest';
import { EditorState } from '@codemirror/state';
import { type HighlightStyle, syntaxTree } from '@codemirror/language';
import { highlightTree } from '@lezer/highlight';

import {
  __resetCodeMirrorLanguageCacheForTests,
  getLoadedCodeMirrorLanguage,
  hasCodeMirrorLanguage,
  loadCodeMirrorLanguage,
  resolveCodeMirrorLanguageKey,
} from '../codemirrorLanguages';
import { githubLightHighlight, githubDarkHighlight } from '../codemirrorGithubTheme';

async function highlightedClassWithTheme(
  alias: string,
  source: string,
  token: string,
  highlightStyle: HighlightStyle,
): Promise<string | null> {
  const language = await loadCodeMirrorLanguage(alias);
  if (!language) throw new Error(`No CodeMirror language registered for ${alias}`);

  const from = source.indexOf(token);
  if (from < 0) throw new Error(`Token not found: ${token}`);
  const to = from + token.length;
  const state = EditorState.create({ doc: source, extensions: [language] });
  let classes: string | null = null;
  highlightTree(syntaxTree(state), highlightStyle, (spanFrom, spanTo, className) => {
    if (spanFrom <= from && spanTo >= to) classes = className;
  });
  return classes;
}

afterEach(() => {
  __resetCodeMirrorLanguageCacheForTests();
});

describe('CodeMirror dynamic language loader', () => {
  it('normalizes aliases, caches loaded extensions, and deduplicates concurrent loads', async () => {
    expect(resolveCodeMirrorLanguageKey('PY')).toBe('python');
    expect(resolveCodeMirrorLanguageKey('SOL')).toBe('solidity');
    expect(resolveCodeMirrorLanguageKey('unknown-lang')).toBeNull();
    expect(hasCodeMirrorLanguage('rust')).toBe(true);
    expect(hasCodeMirrorLanguage('plaintext')).toBe(false);
    expect(getLoadedCodeMirrorLanguage('python')).toBeNull();

    const firstPromise = loadCodeMirrorLanguage('python');
    const secondPromise = loadCodeMirrorLanguage('PY');
    expect(firstPromise).toBe(secondPromise);

    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(first).not.toBeNull();
    expect(second).toBe(first);
    expect(getLoadedCodeMirrorLanguage('python')).toBe(first);
    expect(getLoadedCodeMirrorLanguage('py')).toBe(first);
    expect(await loadCodeMirrorLanguage(undefined)).toBeNull();
    expect(await loadCodeMirrorLanguage('plaintext')).toBeNull();
  });

  it.each(['constructor', 'toString', '__proto__', 'valueOf', 'hasOwnProperty'])(
    'treats inherited Object.prototype property name %s as an unknown language',
    async (alias) => {
      expect(resolveCodeMirrorLanguageKey(alias)).toBeNull();
      expect(hasCodeMirrorLanguage(alias)).toBe(false);
      expect(getLoadedCodeMirrorLanguage(alias)).toBeNull();
      await expect(loadCodeMirrorLanguage(alias)).resolves.toBeNull();
    },
  );
});

describe.each([
  ['light', githubLightHighlight],
  ['dark', githubDarkHighlight],
] as const)('CodeMirror language support (%s)', (_theme, style) => {
  const highlightedClass = (alias: string, source: string, token: string) =>
    highlightedClassWithTheme(alias, source, token, style);

  it('highlights Solidity keywords, strings, and comments without changing TypeScript highlighting', async () => {
    const soliditySource =
      'pragma solidity ^0.8.20; contract Vault { uint public balance; string note = "safe"; /* audited */ }';
    const typescriptSource = 'class Vault { readonly note = "safe"; /* audited */ }';

    const solidityKeyword = await highlightedClass('solidity', soliditySource, 'contract');
    const solidityPublic = await highlightedClass('solidity', soliditySource, 'public');
    const solidityString = await highlightedClass('solidity', soliditySource, '"safe"');
    const solidityComment = await highlightedClass('solidity', soliditySource, '/* audited */');

    expect(await highlightedClass('solidity', soliditySource, 'pragma')).toBeTruthy();
    expect(solidityKeyword).toBeTruthy();
    expect(await highlightedClass('SOL', soliditySource, 'contract')).toBe(solidityKeyword);
    expect(solidityPublic).toBe(solidityKeyword);
    expect(solidityKeyword).toBe(await highlightedClass('typescript', typescriptSource, 'class'));
    expect(solidityString).toBe(await highlightedClass('typescript', typescriptSource, '"safe"'));
    expect(solidityComment).toBe(
      await highlightedClass('typescript', typescriptSource, '/* audited */'),
    );
    expect(solidityString).not.toBe(solidityKeyword);
    expect(solidityComment).not.toBe(solidityKeyword);
    expect(
      await highlightedClass('solidity', '/** @notice audited */\ncontract Vault {}', '@notice'),
    ).toBe(solidityComment);
  });

  it('gives Solidity-specific error handling and contract keywords standard highlight roles', async () => {
    const source =
      'contract Vault { function send() public { require(true); revert Failure(); selfdestruct(payable(msg.sender)); } }';
    const keyword = await highlightedClass('solidity', source, 'contract');
    expect(keyword).toBeTruthy();
    expect(await highlightedClass('solidity', source, 'require')).toBe(keyword);
    expect(await highlightedClass('solidity', source, 'revert')).toBe(keyword);
    expect(await highlightedClass('solidity', source, 'selfdestruct')).toBe(keyword);
  });
});
