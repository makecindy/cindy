import JSZip from 'jszip';
import { expect, it } from 'vitest';

import { markdownToDocxBuffer } from '../cindy-docs/loadMarkdownToDocx.js';

async function visibleParagraphs(markdown: string): Promise<string[]> {
  const zip = await JSZip.loadAsync(await markdownToDocxBuffer(markdown));
  const xml = await zip.file('word/document.xml')!.async('string');
  return [...xml.matchAll(/<w:p>.*?<\/w:p>/gs)].map((match) => match[0].replace(/<[^>]+>/g, ''));
}

it('任务清单在 Word 里保留每一项是否完成', async () => {
  const paragraphs = await visibleParagraphs(
    ['- [x] 已**签字**', '- [ ] 待付款', '  1. [X] 开发票', '  2. [ ] 寄出', '- 普通条目'].join('\n'),
  );

  expect(paragraphs).toEqual(['☑ 已签字', '☐ 待付款', '☑ 开发票', '☐ 寄出', '普通条目']);
});

it('任务项含多段内容时只在首段标出完成状态', async () => {
  const paragraphs = await visibleParagraphs('- [x] 首段\n\n  补充说明\n\n- [ ] 下一项');

  expect(paragraphs).toEqual(['☑ 首段', '补充说明', '☐ 下一项']);
});
