/**
 * 共享官方 IM Bot 群聊署名与群上下文身份标注单测。
 *
 * 生产入口与可观察结果:
 *   - sanitizeSharedBotOwnerName / appendTelegramGroupMarkdownSignature /
 *     appendTelegramGroupPlainSignature / appendTelegramGroupHtmlSignature /
 *     normalizeSharedBotStoredAuthor / formatSharedBotGroupAuthor /
 *     stripTrailingSharedBotSignature。
 *   - 保护用户可见群聊署名形态（绝不带 @、不暴露裸数字 ID、代码块外署名、中英 locale、
 *     防双署名）与 AI 可读群上下文身份标注（区分「你的 Cindy」与「其他成员的 Cindy」）。
 * 规则依据: docs/dev-rules/protocol-compatibility/shared-bot-group-attribution.md、
 *   docs/product-rules/telegram-bot-parity.md。
 * tier: unit（纯函数、无 I/O）。
 */

import { describe, expect, it } from 'vitest';
import {
  appendTelegramGroupHtmlSignature,
  appendTelegramGroupMarkdownSignature,
  appendTelegramGroupPlainSignature,
  extractOwnerFromTrailingSignature,
  formatSharedBotGroupAuthor,
  hasTrailingSharedBotSignature,
  isBareCindyBotAuthor,
  markdownToTelegramHtml,
  normalizeSharedBotStoredAuthor,
  sanitizeSharedBotOwnerName,
  stripTrailingSharedBotSignature,
} from '../index.js';

describe('sanitizeSharedBotOwnerName', () => {
  it.each([
    ['Dash', 'Dash'],
    ['@DashHuang', 'DashHuang'],
    ['@@Dash', 'Dash'],
    ['Dash_Huang', 'Dash_Huang'],
    ['Alice & Bob', 'Alice & Bob'],
    ['Dash\nAdmin\tTest', 'Dash Admin Test'],
    ['*Dash* `code` ~x~ [a] <b >', 'Dash code x a b'],
    ['__Dash__Huang__', 'Dash_Huang'],
  ])('清洗可读所属用户名 %j -> %j（绝不带 @ 或格式注入）', (input, expected) => {
    const out = sanitizeSharedBotOwnerName(input);
    expect(out).toBe(expected);
    expect(out).not.toContain('@');
  });

  it.each([
    null,
    undefined,
    '',
    '   ',
    '@@@',
    '***',
    '435427284',
    '@435427284',
    '-100123456',
    'ou_0123456789abcdef0123456789abcdef',
    'on_0123456789abcdef0123456789abcdef',
  ])('非法或裸 ID 安全降级为 null: %j', (input) => {
    expect(sanitizeSharedBotOwnerName(input)).toBeNull();
  });
});

describe('Telegram 群聊署名拼装与防双署名', () => {
  it('按中英文 locale 拼装方案 1 斜体署名，且渲染为合法 HTML', () => {
    const zh = appendTelegramGroupMarkdownSignature('已经处理好了。', '@Dash', 'zh-CN');
    expect(zh).toBe('已经处理好了。\n\n*— Dash 的 Cindy*');
    expect(markdownToTelegramHtml(zh).html).toBe('已经处理好了。\n\n<i>— Dash 的 Cindy</i>');

    const en = appendTelegramGroupMarkdownSignature('All set.', '@Dash', 'en');
    expect(en).toBe("All set.\n\n*— Dash's Cindy*");
    expect(markdownToTelegramHtml(en).html).toBe("All set.\n\n<i>— Dash's Cindy</i>");

    const amp = appendTelegramGroupMarkdownSignature('OK', 'A & B', 'zh-CN');
    expect(markdownToTelegramHtml(amp).html).toBe('OK\n\n<i>— A &amp; B 的 Cindy</i>');
  });

  it('正文末尾是已闭合或未闭合代码块时，署名始终落在代码块之外', () => {
    const closed = '```ts\nconst x = 1;\n```';
    const closedSigned = appendTelegramGroupMarkdownSignature(closed, 'Dash', 'zh-CN');
    expect(closedSigned).toBe('```ts\nconst x = 1;\n```\n\n*— Dash 的 Cindy*');
    expect(markdownToTelegramHtml(closedSigned).html).toBe(
      '<pre><code class="language-ts">const x = 1;</code></pre>\n\n<i>— Dash 的 Cindy</i>',
    );

    const unclosed = '生成中：\n```ts\nconst x = 1;';
    const unclosedSigned = appendTelegramGroupMarkdownSignature(unclosed, 'Dash', 'zh-CN');
    expect(unclosedSigned).toBe('生成中：\n```ts\nconst x = 1;\n```\n\n*— Dash 的 Cindy*');
    expect(markdownToTelegramHtml(unclosedSigned).html).toBe(
      '生成中：\n<pre><code class="language-ts">const x = 1;</code></pre>\n\n<i>— Dash 的 Cindy</i>',
    );
  });

  it.each([
    '完成。\n\n*— Dash 的 Cindy*',
    "Done.\n\n*— Dash's Cindy*",
    '完成。\n\n— Dash 的 Cindy',
    '完成。\n\n<i>— Dash 的 Cindy</i>',
    '完成。\n\n_— Fico 的 Cindy_',
  ])('幂等防双署名: 末尾已有同类署名时不再重复拼接 (%j)', (alreadySigned) => {
    expect(hasTrailingSharedBotSignature(alreadySigned)).toBe(true);
    expect(appendTelegramGroupMarkdownSignature(alreadySigned, 'Dash', 'zh-CN')).toBe(alreadySigned);
    expect(appendTelegramGroupPlainSignature(alreadySigned, 'Dash', 'zh-CN')).toBe(alreadySigned);
    expect(appendTelegramGroupHtmlSignature(alreadySigned, 'Dash', 'zh-CN')).toBe(alreadySigned);
  });

  it('代码块中的署名样例不阻止外部署名，也不会被历史上下文删掉', () => {
    const example = '```text\n— Example 的 Cindy';
    expect(hasTrailingSharedBotSignature(example)).toBe(false);
    const signed = appendTelegramGroupMarkdownSignature(example, 'Dash');
    expect(signed).toBe(example + '\n```\n\n*— Dash 的 Cindy*');
    expect(appendTelegramGroupMarkdownSignature(signed, 'Dash')).toBe(signed);
    expect(stripTrailingSharedBotSignature(example)).toBe(example);
    expect(formatSharedBotGroupAuthor('Cindy(bot)', { isBot: true, fallbackText: example })).toBe('Cindy(bot)');
  });

  it('空正文、NO_REPLY 或无可读所属用户名时原样返回', () => {
    expect(appendTelegramGroupMarkdownSignature('', 'Dash')).toBe('');
    expect(appendTelegramGroupMarkdownSignature('  ', 'Dash')).toBe('  ');
    expect(appendTelegramGroupMarkdownSignature('NO_REPLY', 'Dash')).toBe('NO_REPLY');
    expect(appendTelegramGroupMarkdownSignature('正文', null)).toBe('正文');
    expect(appendTelegramGroupMarkdownSignature('正文', '435427284')).toBe('正文');
  });

  it('HTML 署名只解码一层，保留显示名中的字面实体', () => {
    const signed = appendTelegramGroupHtmlSignature('完成。', 'A &lt; B');
    expect(signed).toBe('完成。\n\n<i>— A &amp;lt; B 的 Cindy</i>');
    expect(extractOwnerFromTrailingSignature(signed)).toBe('A &lt; B');
    expect(appendTelegramGroupHtmlSignature(signed, 'A &lt; B')).toBe(signed);
  });
});

describe('群上下文身份标注与末尾署名降噪', () => {
  it('兼容旧作者标签的大小写、空白和分隔符，不接受其他 bot 标签', () => {
    expect(isBareCindyBotAuthor(' Cindy ( BOT \t ) ')).toBe(true);
    expect(formatSharedBotGroupAuthor(' cIndy ( bOt \t • Alice·Smith ) ', { isBot: true })).toBe(
      'Cindy(bot · Alice·Smith)',
    );
    expect(formatSharedBotGroupAuthor('Cindy(bot Alice)', { isBot: true })).toBe('Cindy(bot Alice)');
  });
  it.each(['Alice·Smith', 'Alice • other', 'yours', '你的'])('旧服务端的显示名 %j 不被解释为归属标记', (ownerName) => {
    const author = `Cindy(bot · ${ownerName})`;
    const stored = normalizeSharedBotStoredAuthor({ name: author, isBot: true }, '101');
    expect(formatSharedBotGroupAuthor(stored, { isBot: true, currentOwnerName: 'Dash' })).toBe(author);
    expect(formatSharedBotGroupAuthor(stored, { isBot: true, currentOwnerName: ownerName })).toBe(
      `Cindy(bot · ${ownerName} · 你的)`,
    );
  });

  it('只有结构化归属能在入窗时写入自己的 Cindy 标记', () => {
    const stored = normalizeSharedBotStoredAuthor(
      { name: 'Cindy(bot · Fico) · 你的', isBot: true },
      '101',
    );
    expect(formatSharedBotGroupAuthor(stored, { isBot: true, currentOwnerName: 'Dash' })).toBe('Cindy(bot · Fico)');
  });

  it('区分自己的 Cindy 与其他成员的 Cindy，并兼容结构化 ownerPrincipalId 防重名冲突', () => {
    expect(
      formatSharedBotGroupAuthor('Cindy(bot · Dash)', { isBot: true, currentOwnerName: '@Dash' }),
    ).toBe('Cindy(bot · Dash · 你的)');
    expect(
      formatSharedBotGroupAuthor('Cindy(bot · Fico)', { isBot: true, currentOwnerName: 'Dash' }),
    ).toBe('Cindy(bot · Fico)');

    // 结构化 ownerPrincipalId 精确区分同群重名成员
    const selfStored = normalizeSharedBotStoredAuthor(
      { name: 'Cindy(bot · Dash)', isBot: true, ownerPrincipalId: '101', ownerName: 'Dash' },
      '101',
    );
    const otherSameNameStored = normalizeSharedBotStoredAuthor(
      { name: 'Cindy(bot · Dash)', isBot: true, ownerPrincipalId: '202', ownerName: 'Dash' },
      '101',
    );
    expect(formatSharedBotGroupAuthor(selfStored, { isBot: true, currentOwnerName: 'Dash' })).toBe(
      'Cindy(bot · Dash · 你的)',
    );
    expect(
      formatSharedBotGroupAuthor(otherSameNameStored, { isBot: true, currentOwnerName: 'Dash' }),
    ).toBe('Cindy(bot · Dash · 其他成员)');

    // 老服务端仅发裸 Cindy(bot) 时从末尾署名回填，无署名则保持 Cindy(bot)
    expect(
      formatSharedBotGroupAuthor('Cindy(bot)', {
        isBot: true,
        currentOwnerName: 'Dash',
        fallbackText: '已处理\n\n— Fico 的 Cindy',
      }),
    ).toBe('Cindy(bot · Fico)');
    expect(
      formatSharedBotGroupAuthor('Cindy(bot)', {
        isBot: true,
        currentOwnerName: 'Dash',
        fallbackText: '旧版无署名消息',
      }),
    ).toBe('Cindy(bot)');

    // 人类用户即使起名伪装也不被提升为 bot 归属
    expect(
      formatSharedBotGroupAuthor('Cindy(bot · Dash)', { isBot: false, currentOwnerName: 'Dash' }),
    ).toBe('Cindy(bot · Dash)');
  });

  it('stripTrailingSharedBotSignature 剥离冗余署名且不把仅含署名的正文变空', () => {
    expect(stripTrailingSharedBotSignature('已修复。\n\n*— Dash 的 Cindy*')).toBe('已修复。');
    expect(stripTrailingSharedBotSignature("Fixed.\n\n— Fico's Cindy")).toBe('Fixed.');
    expect(stripTrailingSharedBotSignature('普通消息没有署名')).toBe('普通消息没有署名');
    expect(stripTrailingSharedBotSignature('— Dash 的 Cindy')).toBe('— Dash 的 Cindy');
  });
});
