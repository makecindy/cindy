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
    expect(stripDanglingBotGroupAttachmentLinkTail('See [report](cindy-attachment://report-att…'))
      .toBe('See report…');
    expect(stripDanglingBotGroupAttachmentLinkTail('结果 [查看](  <cindy-attachment://60000000-00>'))
      .toBe('结果 查看');
    expect(stripDanglingBotGroupAttachmentLinkTail('结果 [查看](\n\t <CINDY-ATTACHMENT://A.b_c:d-9>…'))
      .toBe('结果 查看…');
    expect(stripDanglingBotGroupAttachmentLinkTail('结果 [查看](\u00a0cindy-attachment://'))
      .toBe('结果 查看');
    expect(stripDanglingBotGroupAttachmentLinkTail('前缀 [外[内](cindy-attachment://id'))
      .toBe('前缀 外[内');
    expect(stripDanglingBotGroupAttachmentLinkTail('前缀 [[](cindy-attachment://id'))
      .toBe('前缀 [');
    expect(stripDanglingBotGroupAttachmentLinkTail('前缀 [a[](cindy-attachment://id'))
      .toBe('前缀 a[');
    expect(stripDanglingBotGroupAttachmentLinkTail('前缀 [已闭合] [后[续](cindy-attachment://id…'))
      .toBe('前缀 [已闭合] 后[续…');
    expect(stripDanglingBotGroupAttachmentLinkTail('普通文本 [保留](https://example.com'))
      .toBe('普通文本 [保留](https://example.com');
  });

  it('leaves malformed, closed, multiline, or empty-label tails unchanged', () => {
    const unchangedCases = [
      '',
      '前缀 [](cindy-attachment://id',
      '前缀 [跨行\n标签](cindy-attachment://id',
      '前缀 [跨行\r标签](cindy-attachment://id',
      '前缀 [查看]( < cindy-attachment://id',
      '前缀 [查看](<<cindy-attachment://id',
      '前缀 [查看](cindy-attachment://id>>',
      '前缀 [查看](cindy-attachment://id……',
      '前缀 [查看](cindy-attachment://id…>',
      '前缀 [查看](cindy-attachment://id)',
      '前缀 [查看](cindy-attachment://id ',
      '前缀 [查看](cindy-attachment://a/b',
      '前缀 [查看](cindy-attachment:',
      '前缀 [查看](cİndy-attachment://id',
    ];
    for (const input of unchangedCases) {
      expect(stripDanglingBotGroupAttachmentLinkTail(input)).toBe(input);
    }
  });

  it('handles adversarial repeated brackets and long tails in linear time', () => {
    const repeatedBrackets = '[a'.repeat(40_000);
    const repeatedWithTail = `${repeatedBrackets}](cindy-attachment://abc`;
    const longSpacesWithTail = `[a](${' '.repeat(40_000)}cindy-attachment://abc…`;
    const longIdTail = `[a](cindy-attachment://${'a'.repeat(40_000)}`;
    const longIdOnly = 'a'.repeat(40_000);

    const measureCpu = typeof process.threadCpuUsage === 'function'
      ? (previous?: NodeJS.CpuUsage) => process.threadCpuUsage(previous)
      : (previous?: NodeJS.CpuUsage) => process.cpuUsage(previous);
    const started = measureCpu();
    expect(stripDanglingBotGroupAttachmentLinkTail(repeatedBrackets)).toBe(repeatedBrackets);
    expect(stripDanglingBotGroupAttachmentLinkTail(repeatedWithTail)).toBe(repeatedBrackets.slice(1));
    expect(stripDanglingBotGroupAttachmentLinkTail(longSpacesWithTail)).toBe('a…');
    expect(stripDanglingBotGroupAttachmentLinkTail(longIdTail)).toBe('a');
    expect(stripDanglingBotGroupAttachmentLinkTail(longIdOnly)).toBe(longIdOnly);
    const cpu = measureCpu(started);

    expect((cpu.user + cpu.system) / 1_000).toBeLessThan(500);
  });
});
