import { describe, expect, it } from 'vitest';
import { Text } from '@codemirror/state';

import { findMermaidBlocks } from '../markdownMermaidLivePreview';

function docOf(...lines: string[]): Text {
  return Text.of(lines);
}

describe('findMermaidBlocks', () => {
  it('returns empty for docs without any mermaid fence', () => {
    expect(findMermaidBlocks(docOf('# title', '', 'just text'))).toEqual([]);
  });

  it('extracts a single mermaid block with body source preserved', () => {
    const doc = docOf(
      '# title',
      '',
      '```mermaid',
      'flowchart TD',
      '  A --> B',
      '```',
      '',
      'after',
    );
    const blocks = findMermaidBlocks(doc);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].source).toBe('flowchart TD\n  A --> B');
    expect(blocks[0].bodyFrom).toBe(doc.line(4).from);
    expect(blocks[0].bodyEnd).toBe(doc.line(6).from);
  });

  it('handles an empty mermaid fence (closer right after opener)', () => {
    const doc = docOf('```mermaid', '```');
    const blocks = findMermaidBlocks(doc);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].source).toBe('');
    expect(blocks[0].bodyFrom).toBe(doc.line(2).from);
    expect(blocks[0].bodyEnd).toBe(doc.line(2).from);
  });

  it('skips an open-ended (unterminated) mermaid fence', () => {
    const doc = docOf('```mermaid', 'flowchart TD', '  A --> B');
    expect(findMermaidBlocks(doc)).toEqual([]);
  });

  it('finds two consecutive blocks at distinct positions', () => {
    const doc = docOf(
      '```mermaid',
      'A --> B',
      '```',
      '',
      '```mermaid',
      'C --> D',
      '```',
    );
    const blocks = findMermaidBlocks(doc);
    expect(blocks).toHaveLength(2);
    expect(blocks[0].source).toBe('A --> B');
    expect(blocks[1].source).toBe('C --> D');
    expect(blocks[0].bodyFrom).toBeLessThan(blocks[1].bodyFrom);
  });

  it('finds duplicate-source blocks at distinct positions (the closure-stale case)', () => {
    const doc = docOf(
      '```mermaid',
      'A --> B',
      '```',
      '',
      '```mermaid',
      'A --> B',
      '```',
    );
    const blocks = findMermaidBlocks(doc);
    expect(blocks).toHaveLength(2);
    expect(blocks[0].source).toBe(blocks[1].source);
    expect(blocks[0].bodyFrom).not.toBe(blocks[1].bodyFrom);
    expect(blocks[0].to).toBeLessThan(blocks[1].from);
  });

  it('supports tilde-style fences', () => {
    const doc = docOf('~~~mermaid', 'flowchart TD', '  A --> B', '~~~');
    const blocks = findMermaidBlocks(doc);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].source).toBe('flowchart TD\n  A --> B');
  });

  it('skips fences that do not target mermaid (e.g., plain code blocks)', () => {
    const doc = docOf(
      '```',
      'just code',
      '```',
      '',
      '```javascript',
      'console.log(1);',
      '```',
    );
    expect(findMermaidBlocks(doc)).toEqual([]);
  });

  it('skips a ````mermaid` example nested inside another fenced block', () => {
    const doc = docOf(
      '```markdown',
      '```mermaid',
      'flowchart TD',
      '  A --> B',
      '```',
      '```',
    );
    expect(findMermaidBlocks(doc)).toEqual([]);
  });

  it('skips a ````mermaid` example nested inside an attributed-info fence', () => {
    const doc = docOf(
      '```markdown title="example"',
      '```mermaid',
      'flowchart TD',
      '  A --> B',
      '```',
      '```',
    );
    expect(findMermaidBlocks(doc)).toEqual([]);
  });

  it('skips a 3-backtick mermaid example wrapped in a 4-backtick outer fence', () => {
    const doc = docOf(
      '````markdown',
      '```mermaid',
      'flowchart TD',
      '  A --> B',
      '```',
      '````',
    );
    expect(findMermaidBlocks(doc)).toEqual([]);
  });

  it('matches a real mermaid block opened with 4+ backticks', () => {
    const doc = docOf('````mermaid', 'flowchart TD', '  A --> B', '````');
    const blocks = findMermaidBlocks(doc);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].source).toBe('flowchart TD\n  A --> B');
  });

  it('rejects a too-short closer for a 4-backtick mermaid fence', () => {
    const doc = docOf('````mermaid', '```', 'still inside', '````');
    const blocks = findMermaidBlocks(doc);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].source).toBe('```\nstill inside');
  });

  it('matches a mermaid fence with attribution after the info-string token', () => {
    const doc = docOf(
      '```mermaid title="flow"',
      'flowchart TD',
      '  A --> B',
      '```',
    );
    const blocks = findMermaidBlocks(doc);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].source).toBe('flowchart TD\n  A --> B');
  });

  it('matches a mermaid fence with leading whitespace inside the info string', () => {
    const doc = docOf('``` mermaid', 'flowchart TD', '  A --> B', '```');
    const blocks = findMermaidBlocks(doc);
    expect(blocks).toHaveLength(1);
  });

  it('does NOT match a fence whose info-string token is mermaid-prefixed (mermaidx)', () => {
    const doc = docOf('```mermaidx', 'whatever', '```');
    expect(findMermaidBlocks(doc)).toEqual([]);
  });

  it('does NOT treat a 4-space indented fence as a mermaid block (CommonMark indent rule)', () => {
    const doc = docOf(
      '    ```mermaid',
      '    flowchart TD',
      '      A --> B',
      '    ```',
    );
    expect(findMermaidBlocks(doc)).toEqual([]);
  });

  it('accepts up to 3 spaces of indent on a mermaid fence', () => {
    const doc = docOf('   ```mermaid', 'flowchart TD', '  A --> B', '   ```');
    const blocks = findMermaidBlocks(doc);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].source).toBe('flowchart TD\n  A --> B');
  });

  it('skips a ````mermaid` example nested inside a tilde fence whose info string contains backticks', () => {
    const doc = docOf(
      '~~~markdown title=`example`',
      '```mermaid',
      'flowchart TD',
      '  A --> B',
      '```',
      '~~~',
    );
    expect(findMermaidBlocks(doc)).toEqual([]);
  });

  it('rejects a backtick mermaid fence with backticks inside the info string', () => {
    const doc = docOf(
      '```mermaid title=`example`',
      'flowchart TD',
      '  A --> B',
      '```',
    );
    expect(findMermaidBlocks(doc)).toEqual([]);
  });

  it('accepts a tilde mermaid fence with backticks inside the info string', () => {
    const doc = docOf(
      '~~~mermaid title=`example`',
      'flowchart TD',
      '  A --> B',
      '~~~',
    );
    const blocks = findMermaidBlocks(doc);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].source).toBe('flowchart TD\n  A --> B');
  });

  it('still picks up real mermaid blocks AFTER a non-mermaid fence', () => {
    const doc = docOf(
      '```javascript',
      'const x = 1;',
      '```',
      '',
      '```mermaid',
      'flowchart TD',
      '  A --> B',
      '```',
    );
    const blocks = findMermaidBlocks(doc);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].source).toBe('flowchart TD\n  A --> B');
  });
});
