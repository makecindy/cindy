import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { projectSentPastedPlainText } from '@/components/chat/UserMessage';
import {
  LONG_USER_MESSAGE_VISUAL_LINE_THRESHOLD,
  mayExceedVisualLineThreshold,
} from '@/components/chat/userMessageCollapse';
import type { PastedTextRange } from '@/lib/imageRef';

const sourcePath = resolve(__dirname, '..', 'components', 'chat', 'UserMessage.tsx');
const source = readFileSync(sourcePath, 'utf8').replace(/\r\n/g, '\n');

const LOCALES = ['zh-CN', 'zh-TW', 'en', 'ja', 'ko'] as const;

function makeLog(lines: number): string {
  return Array.from({ length: lines }, (_, i) => `2026-07-29 log line ${i + 1}`).join('\n');
}

describe('projectSentPastedPlainText', () => {
  it('P1 把粘贴段折叠成胶囊文案,前后手打文字原样保留', () => {
    const log = makeLog(440);
    const content = `帮我看这段日志\n${log}\n有什么问题`;
    const start = content.indexOf(log);
    const ranges: PastedTextRange[] = [
      { start, end: start + log.length, display: '粘贴的文本(440 行)' },
    ];

    expect(projectSentPastedPlainText(content, ranges)).toBe(
      '帮我看这段日志\n粘贴的文本(440 行)\n有什么问题',
    );
  });

  it('P1 多段粘贴各自折叠成自己的胶囊文案', () => {
    const first = makeLog(30);
    const second = makeLog(40);
    const content = `A\n${first}\nB\n${second}\nC`;
    const firstStart = content.indexOf(first);
    const secondStart = content.indexOf(second, firstStart + first.length);
    const ranges: PastedTextRange[] = [
      { start: firstStart, end: firstStart + first.length, display: '粘贴的文本(30 行)' },
      { start: secondStart, end: secondStart + second.length, display: '粘贴的文本(40 行)' },
    ];

    expect(projectSentPastedPlainText(content, ranges)).toBe(
      'A\n粘贴的文本(30 行)\nB\n粘贴的文本(40 行)\nC',
    );
  });

  it('P2 没有 range 时原样返回', () => {
    const content = makeLog(440);
    expect(projectSentPastedPlainText(content)).toBe(content);
    expect(projectSentPastedPlainText(content, [])).toBe(content);
  });

  it('P2 range 越界 / 逆序时退化为原文,不截断', () => {
    const content = '帮我看这段日志';
    expect(
      projectSentPastedPlainText(content, [
        { start: 2, end: content.length + 50, display: '粘贴的文本(440 行)' },
      ]),
    ).toBe(content);
    expect(
      projectSentPastedPlainText(content, [{ start: 5, end: 3, display: '粘贴的文本(2 行)' }]),
    ).toBe(content);
  });

  it('P3 只粘一段的消息投影后不再撞收起阈值(不套第二层收起)', () => {
    const log = makeLog(440);
    const content = `看下这段日志\n${log}`;
    const start = content.indexOf(log);
    const ranges: PastedTextRange[] = [
      { start, end: start + log.length, display: '粘贴的文本(440 行)' },
    ];

    expect(mayExceedVisualLineThreshold(content, LONG_USER_MESSAGE_VISUAL_LINE_THRESHOLD)).toBe(
      true,
    );
    expect(
      mayExceedVisualLineThreshold(
        projectSentPastedPlainText(content, ranges),
        LONG_USER_MESSAGE_VISUAL_LINE_THRESHOLD,
      ),
    ).toBe(false);
  });

  it('P3 手打正文本身够长时仍然收起(投影只抵扣被折叠的粘贴段)', () => {
    const typed = Array.from({ length: 40 }, (_, i) => `第 ${i + 1} 行手打说明`).join('\n');
    const log = makeLog(200);
    const content = `${typed}\n${log}`;
    const start = content.indexOf(log);
    const ranges: PastedTextRange[] = [
      { start, end: start + log.length, display: '粘贴的文本(200 行)' },
    ];

    expect(
      mayExceedVisualLineThreshold(
        projectSentPastedPlainText(content, ranges),
        LONG_USER_MESSAGE_VISUAL_LINE_THRESHOLD,
      ),
    ).toBe(true);
  });
});

describe('UserMessage pasted-text chip wiring', () => {
  it('S1 粘贴段胶囊接上 onClick,hover tooltip 不再是查看全文的唯一出口', () => {
    const chipBlock = source.slice(
      source.indexOf("if (token.kind === 'pasted')"),
      source.indexOf("if (token.kind === 'pasted')") + 1200,
    );
    expect(chipBlock).toContain('onPastedTextChipClick');
    expect(chipBlock).toContain('onClick:');
    expect(chipBlock).toContain('event.currentTarget');
    expect(source.match(/handlePastedTextChipClick/g)?.length).toBe(3);
  });

  it('S2 ToolPayloadLightbox 以只读 text 模式挂载', () => {
    const lightboxStart = source.indexOf('{pastedTextPreview !== null && (');
    expect(lightboxStart).toBeGreaterThan(-1);
    const lightboxBlock = source.slice(lightboxStart, lightboxStart + 600);
    expect(lightboxBlock).toContain('<ToolPayloadLightbox');
    expect(lightboxBlock).toContain("kind: 'text'");
    expect(lightboxBlock).toContain("t('newChat.pastedText.previewTitle')");
    expect(lightboxBlock).toContain('triggerRef={activeFileChipRef}');
    expect(lightboxBlock).not.toContain('textEdit');
  });

  it('S3 测量镜像与收起态渲染共用同一份投影正文', () => {
    expect(source).toContain(
      'mayExceedVisualLineThreshold(collapseMeasureBody, collapseThreshold)',
    );
    expect(source).toContain(
      'useUserMessageAutoCollapse(collapseMeasureBody, collapseMeasureEnabled, collapseThreshold)',
    );
    expect(source.match(/\{collapseMeasureBody\}/g)?.length).toBe(1);
    expect(source).toMatch(/longMessageCollapsed\s*\n\s*\? renderContent\(\n\s*displayBubbleBody,/);
    expect(source).toContain('bubbleAgentReferences,\n                              false,');
    expect(source).toContain('bubbleBody === ghostBody');
  });

  it('S4 previewTitle 在四种界面语言里都有', () => {
    for (const locale of LOCALES) {
      const localePath = resolve(__dirname, '..', 'i18n', 'locales', locale, 'common.json');
      const parsed = JSON.parse(readFileSync(localePath, 'utf8')) as {
        newChat: { pastedText: { previewTitle?: string } };
      };
      expect(parsed.newChat.pastedText.previewTitle, locale).toBeTruthy();
    }
  });
});
