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
    .replaceAll('&gt;', '>');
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

it('正文中的字符引用只还原一次，生成的尖括号不再作为换行标签解析', async () => {
  const xml = await documentXml(
    '**R&amp;D** &lt;br&gt; &#65; &#x1F642; &amp;lt;\n\n| 说明 |\n|---|\n| &copy; 2026 |',
  );

  expect(xml).toContain('R&amp;D');
  expect(xml).toContain('&lt;br&gt; A 🙂 &amp;lt;');
  expect(xml).toContain('© 2026');
  expect(xml).not.toContain('<w:br/>');
});

it('代码、转义和不完整的引用保留原文，不引入 Word XML 不接受的字符', async () => {
  const xml = await documentXml(
    '`&amp;` 和 \\&lt; 和 &amp &#65 &unknown; &#1; &#xFFFF;\n\n```\n&gt;\n```',
  );

  expect(xml).toContain('&amp;amp;');
  expect(visibleText(xml)).toContain(
    '&amp;lt; 和 &amp;amp &amp;#65 &amp;unknown; &amp;#1; &amp;#xFFFF;',
  );
  expect(xml).toContain('&amp;gt;');
});
