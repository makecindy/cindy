import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import { describe, expect, it, vi } from 'vitest';
import type { Element, Root } from 'hast';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import { unified, type Plugin } from 'unified';
import { VFile } from 'vfile';

const calls = vi.hoisted(() => ({ highlighted: 0, highlightedChars: 0 }));
vi.mock('rehype-highlight', async (importOriginal) => {
  const original = await importOriginal<typeof import('rehype-highlight')>();
  return {
    default: (...options: Parameters<typeof original.default>) => {
      const transform = original.default(...options);
      return (...args: Parameters<typeof transform>) => {
        const visit = (node: Root | Element) => {
          if (
            node.type === 'element' &&
            node.tagName === 'code' &&
            !node.properties.className?.toString().includes('no-highlight')
          ) {
            calls.highlighted++;
            for (const child of node.children) {
              if (child.type === 'text') calls.highlightedChars += child.value.length;
            }
          }
          for (const child of node.children) if (child.type === 'element') visit(child);
        };
        visit(args[0]);
        return transform(...args);
      };
    },
  };
});

import {
  DEFER_STREAMING_CODE_LENGTH,
  rehypeHighlightShared,
  rehypeHighlightStreaming,
  VIEWPORT_HIGHLIGHT_ATTR,
  VIEWPORT_HIGHLIGHT_MIN_CHARS,
  VIEWPORT_HIGHLIGHT_PROP,
} from '../rehypeHighlightShared';

const render = (markdown: string) =>
  renderToStaticMarkup(
    createElement(ReactMarkdown, { rehypePlugins: [rehypeHighlightShared] }, markdown),
  );

describe('rehypeHighlightShared', () => {
  it.each(['solidity', 'sol'])('highlights Solidity fence %s', lang => {
    const html = render('```' + lang + '\ncontract Example { string public message = "hello"; /* note */ }\n```');
    expect(html).toContain('hljs-keyword');
    expect(html).toContain('hljs-string');
    expect(html).toContain('hljs-comment');
  });
  it('reuses one transformer (one lowlight registry) for every processor', () => {
    expect(rehypeHighlightShared()).toBe(rehypeHighlightShared());
  });

  it('keeps highlighting each render, including unknown languages', () => {
    expect(render('```ts\nconst a = 1;\n```')).toContain('hljs-keyword');
    expect(render('```python\ndef f():\n    return 1\n```')).toContain('hljs-keyword');
    expect(render('```unknown-lang\nx\n```')).toContain(
      '<pre><code class="hljs language-unknown-lang">x',
    );
  });

  it.each([
    ['protobuf', 'syntax = "proto3"; message Item { string name = 1; }'],
    ['powershell', 'function Get-Item { return $true }'],
    ['fsharp', 'let answer = 42'],
    ['http', 'GET /items HTTP/1.1'],
  ])('highlights %s outside the editor', (lang, code) => {
    expect(render(`\`\`\`${lang}\n${code}\n\`\`\``)).toContain('<span class="hljs-');
  });

  it('reuses stable code while keeping downstream mutations out of future documents', () => {
    const code = '```ts\nconst cachedValue = 123;\n```';
    const before = calls.highlighted;
    const mutate: Plugin<[], Root> = () => (tree) => {
      const pre = tree.children.find(
        (node) => node.type === 'element' && node.tagName === 'pre',
      ) as Element;
      (pre.children[0] as Element).children = [{ type: 'text', value: 'mutated downstream' }];
    };
    renderToStaticMarkup(
      createElement(ReactMarkdown, { rehypePlugins: [rehypeHighlightShared, mutate] }, code),
    );
    const html = render(code + '\n\nstreaming tail');
    expect(html).toContain('cachedValue');
    expect(html).not.toContain('mutated downstream');
    expect(calls.highlighted - before).toBe(1);
    expect(render('```ts\nconst cachedValue = 456;\n```')).toContain('456');
    expect(calls.highlighted - before).toBe(2);
  });

  it('preserves unknown-language diagnostics and explicit opt-outs on repeated documents', () => {
    for (let i = 0; i < 2; i++) {
      const node: Element = {
        type: 'element',
        tagName: 'code',
        properties: { className: ['language-not-a-language'] },
        children: [{ type: 'text', value: 'sample' }],
      };
      const tree: Root = {
        type: 'root',
        children: [{ type: 'element', tagName: 'pre', properties: {}, children: [node] }],
      };
      const file = unified()
        .use(function () {
          this.parser = () => tree;
          this.compiler = () => '';
        })
        .use(rehypeHighlightShared)
        .processSync('');
      expect(file.messages).toHaveLength(1);
      expect(node.children).toEqual([{ type: 'text', value: 'sample' }]);
    }
    expect(render('```no-highlight\nconst a = 1;\n```')).not.toContain('hljs-keyword');
  });

  it('does not reuse results across languages and delegates oversized blocks to viewport highlighting', () => {
    const source = 'const languageSpecificValue = true;';
    expect(render('```ts\n' + source + '\n```')).toContain('hljs-keyword');
    expect(render('```plaintext\n' + source + '\n```')).not.toContain('hljs-keyword');

    const largePlain = '```plaintext\n' + 'x'.repeat(VIEWPORT_HIGHLIGHT_MIN_CHARS + 1024) + '\n```';
    const beforePlain = calls.highlighted;
    const plainHtml = render(largePlain);
    expect(calls.highlighted - beforePlain).toBe(0);
    expect(plainHtml).not.toContain('hljs-keyword');
    expect(plainHtml).not.toContain(VIEWPORT_HIGHLIGHT_ATTR);

    const largeTs =
      '```ts\n' +
      'export const item = 1;\n'.repeat(Math.ceil((VIEWPORT_HIGHLIGHT_MIN_CHARS + 1024) / 23)) +
      '```';
    const beforeTs = calls.highlighted;
    const tsHtml = render(largeTs);
    expect(calls.highlighted - beforeTs).toBe(0);
    expect(tsHtml).toContain(`${VIEWPORT_HIGHLIGHT_ATTR}="ts"`);
    expect(tsHtml).toContain('class="hljs language-ts"');
    expect(tsHtml).not.toContain('<span class="hljs-');

    const largeUnknown =
      '```unknown-lang\n' + 'x'.repeat(VIEWPORT_HIGHLIGHT_MIN_CHARS + 1024) + '\n```';
    const beforeUnknown = calls.highlighted;
    const unknownHtml = render(largeUnknown);
    expect(calls.highlighted - beforeUnknown).toBe(0);
    expect(unknownHtml).not.toContain(VIEWPORT_HIGHLIGHT_ATTR);
    expect(unknownHtml).not.toContain('<span class="hljs-');
  });

  it('keeps large unclosed streaming fences deferred without viewport highlight until sealed', () => {
    const body = 'export const streamed = 42;\n'.repeat(1000);
    const openFence = '```ts\n' + body;
    const before = calls.highlighted;
    const streamingHtml = renderToStaticMarkup(
      createElement(ReactMarkdown, { rehypePlugins: [rehypeHighlightStreaming] }, openFence),
    );
    expect(calls.highlighted - before).toBe(0);
    expect(streamingHtml).not.toContain('<span class="hljs-');
    expect(streamingHtml).not.toContain(VIEWPORT_HIGHLIGHT_ATTR);

    const closedHtml = render(openFence + '```');
    expect(calls.highlighted - before).toBe(0);
    expect(closedHtml).not.toContain('<span class="hljs-');
    expect(closedHtml).toContain(`${VIEWPORT_HIGHLIGHT_ATTR}="ts"`);
  });

  it('isolates nested HAST property mutations on cached hits across renders', () => {
    const code = '```ts\nexport const clonedToken = 987;\n```';
    const mutateNestedClass: Plugin<[], Root> = () => (tree) => {
      const pre = tree.children.find(
        (node) => node.type === 'element' && node.tagName === 'pre',
      ) as Element;
      const codeEl = pre.children[0] as Element;
      const firstSpan = codeEl.children.find((child) => child.type === 'element') as Element;
      const className = firstSpan.properties.className as string[];
      className.push('mutated-nested-class');
    };
    renderToStaticMarkup(
      createElement(ReactMarkdown, { rehypePlugins: [rehypeHighlightShared] }, code),
    );
    const mutatedHtml = renderToStaticMarkup(
      createElement(ReactMarkdown, { rehypePlugins: [rehypeHighlightShared, mutateNestedClass] }, code),
    );
    expect(mutatedHtml).toContain('mutated-nested-class');
    const nextHtml = render(code);
    expect(nextHtml).toContain('hljs-keyword');
    expect(nextHtml).not.toContain('mutated-nested-class');
  });

  it('does not cache unclosed streaming fences or evict completed prefix blocks during growth', () => {
    const stablePrefix = 'const stablePrefixBlock = 42;\n';
    const completedBlock = '```ts\n' + stablePrefix + '```';
    const before = calls.highlighted;

    render(completedBlock);
    expect(calls.highlighted - before).toBe(1);

    const growingUnclosed1 = completedBlock + '\n\n```ts\n' + stablePrefix + 'const step1 = 1;';
    const growingUnclosed2 = growingUnclosed1 + '\nconst step2 = 2;';
    expect(render(growingUnclosed1)).toContain('step1');
    expect(calls.highlighted - before).toBe(2);
    expect(render(growingUnclosed2)).toContain('step2');
    expect(calls.highlighted - before).toBe(3);

    expect(render(completedBlock)).toContain('stablePrefixBlock');
    expect(calls.highlighted - before).toBe(3);

    const repairedClosed1 = completedBlock + '\n\n```ts\n' + stablePrefix + 'const repaired1 = 1;\n```';
    const repairedClosed2 = completedBlock + '\n\n```ts\n' + stablePrefix + 'const repaired1 = 1;\nconst repaired2 = 2;\n```';
    expect(render(repairedClosed1)).toContain('repaired1');
    expect(calls.highlighted - before).toBe(4);
    expect(render(repairedClosed2)).toContain('repaired2');
    expect(calls.highlighted - before).toBe(5);

    expect(render(completedBlock)).toContain('stablePrefixBlock');
    expect(calls.highlighted - before).toBe(5);
  });

  it.each([
    { frames: 4, expectedCalls: 5, expectedChars: (10 + 4) * 1024 },
    { frames: 16, expectedCalls: 8, expectedChars: (28 + 16) * 1024 },
    { frames: 64, expectedCalls: 7, expectedChars: 28 * 1024 },
  ])(
    'caps synchronous highlighting work for $frames KiB growing streaming fences',
    ({ frames, expectedCalls, expectedChars }) => {
      const processor = unified()
        .use(remarkParse)
        .use(remarkRehype)
        .use(rehypeHighlightStreaming);
      const runFence = (source: string) => {
        const file = new VFile(source);
        return processor.runSync(processor.parse(file), file) as Root;
      };
      const firstCodeNode = (tree: Root): Element => {
        const pre = tree.children.find(
          (node): node is Element => node.type === 'element' && node.tagName === 'pre',
        )!;
        return pre.children[0] as Element;
      };
      const chunk = (`const sample_${frames} = 1; //`).padEnd(1023, 'x') + '\n';
      const callsBefore = calls.highlighted;
      const charsBefore = calls.highlightedChars;
      let lastStreamingTree: Root | undefined;
      for (let frame = 1; frame <= frames; frame++) {
        lastStreamingTree = runFence('~~~js\n' + chunk.repeat(frame));
      }
      const closedTree = runFence('~~~js\n' + chunk.repeat(frames) + '~~~');
      expect(calls.highlighted - callsBefore).toBe(expectedCalls);
      expect(calls.highlightedChars - charsBefore).toBe(expectedChars);
      const lastStreamingCode = firstCodeNode(lastStreamingTree!);
      if (frames * 1024 >= DEFER_STREAMING_CODE_LENGTH) {
        expect(lastStreamingCode.children.every((child) => child.type === 'text')).toBe(true);
      }
      const closedCode = firstCodeNode(closedTree);
      if (frames * 1024 >= VIEWPORT_HIGHLIGHT_MIN_CHARS) {
        expect(closedCode.properties[VIEWPORT_HIGHLIGHT_PROP]).toBe('js');
      } else {
        expect(closedCode.children.some((child) => child.type === 'element')).toBe(true);
      }
    },
  );

  it('defers 256 KiB streaming and sealed fences without synchronous highlighting', () => {
    const processor = unified()
      .use(remarkParse)
      .use(remarkRehype)
      .use(rehypeHighlightStreaming);
    const chunk = 'const hugeFenceSample = 1; //'.padEnd(1023, 'x') + '\n';
    const body = chunk.repeat(256);
    const callsBefore = calls.highlighted;
    const charsBefore = calls.highlightedChars;
    const openFile = new VFile('~~~js\n' + body);
    const openTree = processor.runSync(processor.parse(openFile), openFile) as Root;
    const closedFile = new VFile('~~~js\n' + body + '~~~');
    const closedTree = processor.runSync(processor.parse(closedFile), closedFile) as Root;
    expect(calls.highlighted - callsBefore).toBe(0);
    expect(calls.highlightedChars - charsBefore).toBe(0);
    const openCode = (openTree.children[0] as Element).children[0] as Element;
    const closedCode = (closedTree.children[0] as Element).children[0] as Element;
    expect(openCode.children.every((child) => child.type === 'text')).toBe(true);
    expect(closedCode.properties[VIEWPORT_HIGHLIGHT_PROP]).toBe('js');
  });

  it('never invokes highlighter while streaming plain prose frames', () => {
    const processor = unified()
      .use(remarkParse)
      .use(remarkRehype)
      .use(rehypeHighlightStreaming);
    const callsBefore = calls.highlighted;
    for (let frame = 1; frame <= 16; frame++) {
      const file = new VFile('word '.repeat(frame));
      processor.runSync(processor.parse(file), file);
    }
    expect(calls.highlighted - callsBefore).toBe(0);
  });
});
