import { describe, expect, it } from 'vitest';
import { EditorState } from '@codemirror/state';
import { type HighlightStyle, syntaxTree } from '@codemirror/language';
import { highlightTree } from '@lezer/highlight';

import { getCodeMirrorLanguage } from '../codemirrorLanguages';
import { githubLightHighlight, githubDarkHighlight } from '../codemirrorGithubTheme';

function highlightedClassWithTheme(alias: string, source: string, token: string, highlightStyle: HighlightStyle): string | null {
  const language = getCodeMirrorLanguage(alias);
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

describe.each([['light', githubLightHighlight], ['dark', githubDarkHighlight]] as const)('CodeMirror language support (%s)', (_theme, style) => {
  const highlightedClass = (alias: string, source: string, token: string) =>
    highlightedClassWithTheme(alias, source, token, style);
  it('highlights Solidity keywords, strings, and comments without changing TypeScript highlighting', () => {
    const soliditySource =
      'pragma solidity ^0.8.20; contract Vault { uint public balance; string note = "safe"; /* audited */ }';
    const typescriptSource = 'class Vault { readonly note = "safe"; /* audited */ }';

    const solidityKeyword = highlightedClass('solidity', soliditySource, 'contract');
    const solidityPublic = highlightedClass('solidity', soliditySource, 'public');
    const solidityString = highlightedClass('solidity', soliditySource, '"safe"');
    const solidityComment = highlightedClass('solidity', soliditySource, '/* audited */');

    expect(highlightedClass('solidity', soliditySource, 'pragma')).toBeTruthy();
    expect(solidityKeyword).toBeTruthy();
    expect(highlightedClass('SOL', soliditySource, 'contract')).toBe(solidityKeyword);
    expect(solidityPublic).toBe(solidityKeyword);
    expect(solidityKeyword).toBe(highlightedClass('typescript', typescriptSource, 'class'));
    expect(solidityString).toBe(highlightedClass('typescript', typescriptSource, '"safe"'));
    expect(solidityComment).toBe(highlightedClass('typescript', typescriptSource, '/* audited */'));
    expect(solidityString).not.toBe(solidityKeyword);
    expect(solidityComment).not.toBe(solidityKeyword);
    expect(highlightedClass('solidity', '/** @notice audited */\ncontract Vault {}', '@notice')).toBe(solidityComment);
  });

  it('gives Solidity-specific error handling and contract keywords standard highlight roles', () => {
    const source = 'contract Vault { function send() public { require(true); revert Failure(); selfdestruct(payable(msg.sender)); } }';
    const keyword = highlightedClass('solidity', source, 'contract');
    expect(keyword).toBeTruthy();
    expect(highlightedClass('solidity', source, 'require')).toBe(keyword);
    expect(highlightedClass('solidity', source, 'revert')).toBe(keyword);
    expect(highlightedClass('solidity', source, 'selfdestruct')).toBe(keyword);
  });
});
