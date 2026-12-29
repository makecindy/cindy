import { describe, expect, it } from 'vitest';
import {
  buildBotGroupAttachmentLinkHref,
  parseBotGroupAttachmentLinkHref,
  stripBotGroupAttachmentLinks,
  stripDanglingBotGroupAttachmentLinkTail,
} from '../botGroupAttachmentLinks.js';

describe('botGroupAttachmentLinks', () => {
  it('builds and parses strict attachment link hrefs', () => {
    const id = '60000000-0000-4000-8000-000000000001';
    const href = buildBotGroupAttachmentLinkHref(id);
    expect(href).toBe(`cindy-attachment://${id}`);
    expect(parseBotGroupAttachmentLinkHref(href)).toBe(id);
    expect(parseBotGroupAttachmentLinkHref(`CINDY-ATTACHMENT://${id}`)).toBe(id);
    expect(parseBotGroupAttachmentLinkHref('cindy-attachment://../../etc/passwd')).toBeNull();
    expect(parseBotGroupAttachmentLinkHref('cindy-attachment://a/b')).toBeNull();
    expect(parseBotGroupAttachmentLinkHref('cindy-attachment://a?x=1')).toBeNull();
    expect(parseBotGroupAttachmentLinkHref('file:///tmp/a.png')).toBeNull();
    expect(buildBotGroupAttachmentLinkHref('../escape')).toBeNull();
  });

  it('strips inline attachment links to labels while leaving code and external links intact', () => {
    const id = '60000000-0000-4000-8000-000000000001';
    const input = [
      `| 项 | 截图 | 链接 |`,
      `| --- | --- | --- |`,
      `| 首页 | [查看](cindy-attachment://${id}) | [文档](https://example.com) |`,
      `[完整验收记录](<cindy-attachment://${id}>) · [\`a[0].json\`](cindy-attachment://${id})`,
      '示例：`[保留](cindy-attachment://60000000-0000-4000-8000-000000000001)`',
      '```md',
      `[代码块保留](cindy-attachment://${id})`,
      '```',
    ].join('\n');
    expect(stripBotGroupAttachmentLinks(input)).toBe([
      `| 项 | 截图 | 链接 |`,
      `| --- | --- | --- |`,
      `| 首页 | 查看 | [文档](https://example.com) |`,
      '完整验收记录 · `a[0].json`',
      '示例：`[保留](cindy-attachment://60000000-0000-4000-8000-000000000001)`',
      '```md',
      `[代码块保留](cindy-attachment://${id})`,
      '```',
    ].join('\n'));
  });

  it('cleans truncated attachment link tails after length clipping', () => {
    expect(stripDanglingBotGroupAttachmentLinkTail('结果 [查看](cindy-attachment://60000000-00'))
      .toBe('结果 查看');
    expect(stripDanglingBotGroupAttachmentLinkTail('普通文本 [保留](https://example.com'))
      .toBe('普通文本 [保留](https://example.com');
  });
});
