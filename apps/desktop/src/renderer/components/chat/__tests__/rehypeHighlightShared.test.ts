import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import { describe, expect, it, vi } from 'vitest';
import type { Element, Root } from 'hast';
import { unified, type Plugin } from 'unified';

const calls = vi.hoisted(() => ({ highlighted: 0 }));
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
          )
            calls.highlighted++;
          for (const child of node.children) if (child.type === 'element') visit(child);
        };
        visit(args[0]);
        return transform(...args);
      };
    },
  };
});

import { rehypeHighlightShared } from '../rehypeHighlightShared';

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

  it('does not reuse results across languages or retain oversized blocks', () => {
    const source = 'const languageSpecificValue = true;';
    expect(render('```ts\n' + source + '\n```')).toContain('hljs-keyword');
    expect(render('```plaintext\n' + source + '\n```')).not.toContain('hljs-keyword');
    const large = '```plaintext\n' + 'x'.repeat(70_000) + '\n```';
    const before = calls.highlighted;
    render(large);
    render(large);
    expect(calls.highlighted - before).toBe(2);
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
});
