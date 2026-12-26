import JSZip from 'jszip';
import { expect, it } from 'vitest';

import { markdownToDocxBuffer } from '../cindy-docs/loadMarkdownToDocx.js';

async function documentXml(markdown: string): Promise<string> {
  const zip = await JSZip.loadAsync(await markdownToDocxBuffer(markdown));
  return zip.file('word/document.xml')!.async('string');
}

function visibleText(xml: string): string {
  return xml
    .replace(/<w:br\/>/g, '\n')
    .replace(/<w:p\/>|<\/w:p>/g, '¶')
    .replace(/<[^>]+>/g, '')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"');
}

it('表格和段落里的 br 标签变成 Word 换行,不留下标签文字', async () => {
  const text = visibleText(
    await documentXml('| 步骤 |\n|---|\n| 第一步<br>第二步<br/>**第三步<BR />完成** |\n\n上行<br>下行'),
  );

  expect(text).toContain('第一步\n第二步\n第三步\n完成¶');
  expect(text).toContain('上行\n下行¶');
  expect(text).not.toMatch(/<br/i);
});

it('独占一行的 br 标签变成空行', async () => {
  const text = visibleText(await documentXml('上段\n\n<br>\n\n下段'));

  expect(text).toContain('上段¶¶下段¶');
});

it('连续独占多行的 br 标签各自变成空行', async () => {
  const text = visibleText(await documentXml('上段\n\n<br>\n<br>\n\n下段'));

  expect(text).toContain('上段¶¶¶下段¶');
  expect(text).not.toMatch(/<br/i);
});

it('独占一行的 br 标签后紧跟正文时下一行不被当成标签文字', async () => {
  const text = visibleText(await documentXml('上段\n\n<br>\n下段'));

  expect(text).toContain('上段¶¶下段¶');
  expect(text).not.toMatch(/<br/i);
});

it('代码和其他标签仍按原文保留', async () => {
  const text = visibleText(await documentXml('写 `<br>` 换行,按 <kbd>Enter</kbd>'));

  expect(text).toContain('写 <br> 换行,按 <kbd>Enter</kbd>¶');
});

it('独占 br 后保留缩进代码的首行及代码样式', async () => {
  for (const prefix of ['<br>\n', '<br>\n<br>\n', '<br>\n\n']) {
    const xml = await documentXml(`${prefix}    # keep this comment\n    print("hello")`);
    const text = visibleText(xml);

    expect(text).toContain('# keep this comment');
    expect(text).toContain('print("hello")');
    const paragraphs = xml.match(/<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g) ?? [];
    for (const line of ['# keep this comment', 'print(&quot;hello&quot;)']) {
      const paragraph = paragraphs.find((item) => item.includes(line));
      expect(paragraph).toContain('Courier New');
      expect(paragraph).toContain('<w:shd');
    }
    expect(xml).not.toContain('w:val="Heading1"');
  }
});
