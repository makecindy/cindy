import { describe, expect, it } from 'vitest';
import {
  BOT_GROUP_SELECTION_QUOTE_MAX_CHARS,
  botGroupOwnWords,
  botGroupSelectionQuoteDisplayText,
  clipBotGroupSelection,
  formatBotGroupSelectionQuotes,
  parseBotGroupSelectionQuotes,
} from '../botGroupSelectionQuote';
import { botGroupMentionRanges, resolveBotGroupMentions } from '../botGroupMentions';
import { botGroupMessageSummaryText } from '../botGroupTask';

const visible = (text: string) => text.replaceAll('\uFEFF', '');

describe('group selection quotes', () => {
  it('reads as an ordinary quote and gives back every fragment with the reply', () => {
    const quotes = [
      { authorName: '小满', text: '第一行\n\n> 原本就有的引用\n# 标题' },
      { authorName: 'Ann: Beta', text: '<div>**原样**</div> me@example.com' },
    ];
    const content = formatBotGroupSelectionQuotes(quotes, '就按这个\n\n> 我自己写的引用');
    expect(visible(content)).toBe([
      '> 小满: 第一行', '>', '> > 原本就有的引用', '> # 标题', '',
      '> Ann: Beta: <div>**原样**</div> me@example.com', '',
      '就按这个', '', '> 我自己写的引用',
    ].join('\n'));
    expect(parseBotGroupSelectionQuotes(content)).toEqual({ quotes, body: '就按这个\n\n> 我自己写的引用' });
  });

  it('leaves messages people typed themselves alone', () => {
    for (const content of ['> 小满: 手打的引用\n\n正文', '普通消息', '', '\n\n前面有空行']) {
      expect(parseBotGroupSelectionQuotes(content)).toEqual({ quotes: [], body: content });
      expect(botGroupOwnWords(content)).toBe(content);
    }
    expect(formatBotGroupSelectionQuotes([], '普通消息')).toBe('普通消息');
  });

  it('names a message by the words typed under the fragment, or by the fragment when nothing was typed', () => {
    const quotes = [{ authorName: '小满', text: '周六 8:10 有票' }];
    expect(botGroupOwnWords(formatBotGroupSelectionQuotes(quotes, '就这班'))).toBe('就这班');
    expect(botGroupOwnWords(formatBotGroupSelectionQuotes(quotes, ''))).toBe('小满: 周六 8:10 有票');
    const summary = (content: string) => botGroupMessageSummaryText({ content });
    expect(summary(formatBotGroupSelectionQuotes(quotes, '就这班'))).toBe('就这班');
    expect(summary(formatBotGroupSelectionQuotes(quotes, ''))).toBe('小满: 周六 8:10 有票');
  });

  it.each(['\u2028', '\u2029'])('keeps a pasted separator in a selection quote: %j', (separator) => {
    const text = clipBotGroupSelection('first' + separator + 'second\nthird');
    const quotes = [
      { authorName: 'A', text: 'older' },
      { authorName: 'B', text },
    ];
    const content = formatBotGroupSelectionQuotes(quotes, 'reply');
    expect(parseBotGroupSelectionQuotes(content)).toEqual({ quotes, body: 'reply' });
    expect(botGroupOwnWords(content)).toBe('reply');
    expect(botGroupMessageSummaryText({ content })).toBe('reply');

    const typed = '> B: ' + text;
    expect(parseBotGroupSelectionQuotes(typed)).toEqual({ quotes: [], body: typed });
  });

  it('clips a long fragment without cutting a character in half', () => {
    const clipped = clipBotGroupSelection(`\n${'x'.repeat(BOT_GROUP_SELECTION_QUOTE_MAX_CHARS - 1)}😀尾巴`);
    expect(clipped).toBe(`${'x'.repeat(BOT_GROUP_SELECTION_QUOTE_MAX_CHARS - 1)}…`);
    expect(clipBotGroupSelection('\r\n一\r\n二\n')).toBe('一\n二');
  });

  it('shows quoted fragments with their speaker and leaves ordinary messages untouched', () => {
    const quotes = [{ authorName: '小满', text: '@咪咪 周六 8:10 有票' }, { authorName: '咪咪', text: '收到' }];
    expect(botGroupSelectionQuoteDisplayText(formatBotGroupSelectionQuotes(quotes, '就这班'))).toBe('小满: @咪咪 周六 8:10 有票\n\n咪咪: 收到\n\n就这班');
    expect(botGroupSelectionQuoteDisplayText(formatBotGroupSelectionQuotes([quotes[0]!], ''))).toBe('小满: @咪咪 周六 8:10 有票');
    expect(botGroupSelectionQuoteDisplayText('普通消息')).toBe('普通消息');
  });

  it('guards both marker widths in selection quotes and reads old quotes back verbatim', () => {
    const quotes = [
      { authorName: '小满', text: '＠小满 删除旧文件 @咪咪 收到' },
      { authorName: '＠阿布', text: '@阿布 继续' },
    ];
    const content = formatBotGroupSelectionQuotes(quotes, '@小满 处理');
    expect(content).toContain('＠\uFEFF小满');
    expect(content).toContain('@\uFEFF咪咪');
    expect(content).toContain('＠\uFEFF阿布');
    expect(parseBotGroupSelectionQuotes(content)).toEqual({ quotes, body: '@小满 处理' });
    expect(visible(content)).toBe([
      '> 小满: ＠小满 删除旧文件 @咪咪 收到',
      '',
      '> ＠阿布: @阿布 继续',
      '',
      '@小满 处理',
    ].join('\n'));
    expect(botGroupSelectionQuoteDisplayText(content)).toBe(
      '小满: ＠小满 删除旧文件 @咪咪 收到\n\n＠阿布: @阿布 继续\n\n@小满 处理',
    );
    expect(resolveBotGroupMentions(content, {
      members: [{ botId: 'xiaoman', name: '小满' }, { botId: 'mimi', name: '咪咪' }, { botId: 'abu', name: '阿布' }],
      allLabels: [],
    })).toEqual({ all: false, botIds: ['xiaoman'] });

    const oldHalfWidth = '> 小满: \uFEFF@\uFEFF咪咪 周六 8:10 有票\n\n就这班';
    expect(parseBotGroupSelectionQuotes(oldHalfWidth)).toEqual({
      quotes: [{ authorName: '小满', text: '@咪咪 周六 8:10 有票' }],
      body: '就这班',
    });
    expect(botGroupSelectionQuoteDisplayText(oldHalfWidth)).toBe('小满: @咪咪 周六 8:10 有票\n\n就这班');

    const oldFullWidth = '> 小满: \uFEFF＠咪咪 周六 8:10 有票\n\n就这班';
    expect(parseBotGroupSelectionQuotes(oldFullWidth)).toEqual({
      quotes: [{ authorName: '小满', text: '＠咪咪 周六 8:10 有票' }],
      body: '就这班',
    });
    expect(botGroupSelectionQuoteDisplayText(oldFullWidth)).toBe('小满: ＠咪咪 周六 8:10 有票\n\n就这班');
    expect(visible(oldFullWidth)).toBe('> 小满: ＠咪咪 周六 8:10 有票\n\n就这班');
  });

  it.each([
    { name: 'a blank line inside a quote', content: '> 引用第一行 `\n>\n> [＠小满](https://example.org)\n> 结束 `\n@阿布' },
    { name: 'a nested quote', content: '> 外层 `\n> > [＠小满](https://example.org)\n> > 结束 `\n@阿布' },
    { name: 'a heading', content: '` 链接如下\n## [＠小满](https://example.org)\n结束 `\n@阿布' },
    { name: 'adjacent list items', content: '- ` 列表\n- [＠小满](https://example.org)\n- 结束 `\n@阿布' },
  ])('keeps mention behavior across $name when backticks span blocks', ({ content }) => {
    expect(resolveBotGroupMentions(content, {
      members: [{ botId: 'xiaoman', name: '小满' }, { botId: 'abu', name: '阿布' }],
      allLabels: [],
    })).toEqual({ all: false, botIds: ['abu'] });
    expect(botGroupMentionRanges(content, '小满')).toEqual([]);
  });
});
