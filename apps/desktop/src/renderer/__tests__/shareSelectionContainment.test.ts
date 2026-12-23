import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'postcss';
import { describe, expect, it } from 'vitest';

const readRendererSource = (relativePath: string): string =>
  readFileSync(resolve(__dirname, '..', relativePath), 'utf8').replace(/\r\n/g, '\n');

const messageStreamSource = readRendererSource('components/chat/MessageStream.tsx');
const globalsSource = readRendererSource('styles/globals.css');
const globalsCss = parse(globalsSource);

function cssRuleBody(selector: string): string {
  let body = '';
  globalsCss.walkRules((rule) => {
    if (rule.selectors.includes(selector)) body += rule.toString();
  });
  return body;
}

describe('分享选择模式的消息布局隔离', () => {
  it('只在分享选择激活时给消息流容器挂状态属性', () => {
    expect(messageStreamSource).toContain(
      "data-share-selection-active={shareSelectionActive ? '' : undefined}",
    );
  });

  it('#5406: 常态消息也保持真实布局，避免 Blink AX 遍历跳过布局的文本', () => {
    const rule = cssRuleBody('.msg-stream-items > *');

    expect(rule).toContain('content-visibility: visible;');
    expect(rule).toContain('contain-intrinsic-size: none;');
    globalsCss.walkRules((candidate) => {
      if (!candidate.selector.includes('.msg-stream-items')) return;
      candidate.walkDecls('content-visibility', (declaration) => {
        expect(declaration.value).toBe('visible');
      });
    });
  });

  it.each([
    '.msg-stream-items[data-share-selection-active] > [data-share-message-id]',
    '.msg-stream-items[data-share-selection-active] > :has([data-share-message-id])',
  ])('分享模式下可分享消息使用真实布局盒：%s', (selector) => {
    const rule = cssRuleBody(selector);

    expect(rule).toContain('content-visibility: visible;');
    expect(rule).toContain('contain-intrinsic-size: none;');
  });
});
