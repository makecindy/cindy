import { describe, expect, it, vi } from 'vitest';

import { splitMarkdownForCards } from '../cardSplit.js';
import {
  hasOutboundMentionCandidate,
  loadCompleteChatMembers,
  resolveOutboundMentions,
  type OutboundMentionMember,
} from '../outboundMentions.js';

const MEMBERS: OutboundMentionMember[] = [
  { memberId: 'ou_alex', name: 'Alex (小林)' },
  { memberId: 'ou_bob', name: 'Bob' },
  { memberId: 'ou_dev', name: 'Alex_Dev' },
  { memberId: 'ou_long', name: 'Alexander' },
  { memberId: 'ou_team', name: 'Alex+Team' },
  { memberId: 'ou_uni', name: '🦄 Alex' },
  { memberId: 'ou_star', name: '★ Lin' },
];

describe('feishu outboundMentions', () => {
  it('converts unique display names, parenthetical aliases, CJK-adjacent mentions, and comma-separated mentions', () => {
    const simple: OutboundMentionMember[] = [
      { memberId: 'ou_alex', name: 'Alex (小林)' },
      { memberId: 'ou_bob', name: 'Bob（大明）' },
    ];
    expect(resolveOutboundMentions('@小林 请确认', simple, 'markdown')).toBe('<at id="ou_alex"></at> 请确认');
    expect(resolveOutboundMentions('@Alex 请确认', simple, 'markdown')).toBe('<at id="ou_alex"></at> 请确认');
    expect(resolveOutboundMentions('@Alex (小林) 请确认', simple, 'markdown')).toBe('<at id="ou_alex"></at> 请确认');
    expect(resolveOutboundMentions('请@小林 确认', simple, 'markdown')).toBe('请<at id="ou_alex"></at> 确认');
    expect(resolveOutboundMentions('@Alex,@Bob', simple, 'markdown')).toBe('<at id="ou_alex"></at>,<at id="ou_bob"></at>');
    expect(resolveOutboundMentions('@小林 请确认', simple, 'text')).toBe('<at user_id="ou_alex">小林</at> 请确认');
    expect(resolveOutboundMentions('@Alex,@大明', simple, 'text')).toBe('<at user_id="ou_alex">Alex</at>,<at user_id="ou_bob">大明</at>');
  });

  it('keeps ambiguous names and ambiguous longer prefixes verbatim without falling back to a shorter unique prefix', () => {
    const members: OutboundMentionMember[] = [
      { memberId: 'ou_alex', name: 'Alex' },
      { memberId: 'ou_d1', name: 'Alex Dev' },
      { memberId: 'ou_d2', name: 'Alex Dev' },
      { memberId: 'ou_u1', name: '🦄 Alex' },
      { memberId: 'ou_u2', name: '🦄 Alex' },
    ];
    expect(resolveOutboundMentions('@Alex Dev 请处理', members, 'markdown')).toBe('@Alex Dev 请处理');
    expect(resolveOutboundMentions('@🦄 Alex 请处理', members, 'markdown')).toBe('@🦄 Alex 请处理');
    expect(resolveOutboundMentions('@Alex 请处理', members, 'markdown')).toBe('<at id="ou_alex"></at> 请处理');
  });

  it('resolves symbol-prefixed unique display names', () => {
    expect(resolveOutboundMentions('@🦄 Alex 和 @★ Lin 请看下', MEMBERS, 'markdown')).toBe(
      '<at id="ou_uni"></at> 和 <at id="ou_star"></at> 请看下',
    );
  });

  it('resolves mentions inside Markdown emphasis and whole-sentence emphasis while rejecting cross-boundary splits', () => {
    expect(resolveOutboundMentions('**@Alex** 请处理', MEMBERS, 'markdown')).toBe(
      '**<at id="ou_alex"></at>** 请处理',
    );
    expect(resolveOutboundMentions('*@Alex* 和 _@Bob_', MEMBERS, 'markdown')).toBe(
      '*<at id="ou_alex"></at>* 和 _<at id="ou_bob"></at>_',
    );
    expect(resolveOutboundMentions('**@Alex 请处理**', MEMBERS, 'markdown')).toBe(
      '**<at id="ou_alex"></at> 请处理**',
    );
    expect(resolveOutboundMentions('_@Alex 请处理_', MEMBERS, 'markdown')).toBe(
      '_<at id="ou_alex"></at> 请处理_',
    );
    expect(resolveOutboundMentions('*@Alexander 请处理*', MEMBERS, 'markdown')).toBe(
      '*<at id="ou_long"></at> 请处理*',
    );
    expect(resolveOutboundMentions('@Alex**ander** 请处理', MEMBERS, 'markdown')).toBe(
      '@Alex**ander** 请处理',
    );
    expect(resolveOutboundMentions('**@Alex**ander 请处理', MEMBERS, 'markdown')).toBe(
      '**@Alex**ander 请处理',
    );
    expect(resolveOutboundMentions('**@Alex**+Team 请处理', MEMBERS, 'markdown')).toBe(
      '**@Alex**+Team 请处理',
    );
  });

  it('matches escaped and entity-encoded Markdown names by decoded visible text without falling back to short names', () => {
    expect(resolveOutboundMentions('@Alex\\_Dev 请处理', MEMBERS, 'markdown')).toBe(
      '<at id="ou_dev"></at> 请处理',
    );
    expect(resolveOutboundMentions('@Alex&#95;Dev 请处理', MEMBERS, 'markdown')).toBe(
      '<at id="ou_dev"></at> 请处理',
    );
    const ambiguousDev: OutboundMentionMember[] = [
      { memberId: 'ou_alex', name: 'Alex' },
      { memberId: 'ou_d1', name: 'Alex_Dev' },
      { memberId: 'ou_d2', name: 'Alex_Dev' },
    ];
    expect(resolveOutboundMentions('@Alex\\_Dev 请处理', ambiguousDev, 'markdown')).toBe(
      '@Alex\\_Dev 请处理',
    );
    expect(resolveOutboundMentions('\\@Alex 和 &#64;Alex 和 &commat;Alex', MEMBERS, 'markdown')).toBe(
      '\\@Alex 和 &#64;Alex 和 &commat;Alex',
    );
    expect(hasOutboundMentionCandidate('\\@Alex &#64;Alex', 'markdown')).toBe(false);
    expect(
      resolveOutboundMentions('@Cafe\u0301 请看', [{ memberId: 'ou_cafe', name: 'Café' }], 'markdown'),
    ).toBe('<at id="ou_cafe"></at> 请看');
  });

  it('protects code spans, escaped backticks, cross-paragraph lone backticks, container fences, and indented code while allowing 4-space nested lists', () => {
    expect(hasOutboundMentionCandidate('Use \\` to write `hello @Alex`.', 'markdown')).toBe(false);
    expect(resolveOutboundMentions('Use \\` to write `hello @Alex` and @Alex', MEMBERS, 'markdown')).toBe(
      'Use \\` to write `hello @Alex` and <at id="ou_alex"></at>',
    );
    const crossPara = 'The backtick character is `.\n\nExample: `hello @Alex`.\n\nAnd `multi\n@Alex` then @Alex';
    expect(resolveOutboundMentions(crossPara, MEMBERS, 'markdown')).toBe(
      'The backtick character is `.\n\nExample: `hello @Alex`.\n\nAnd `multi\n@Alex` then <at id="ou_alex"></at>',
    );
    const quotedFence = '> ```\n> ```foo\n> @Alex\n> ```';
    expect(hasOutboundMentionCandidate(quotedFence, 'markdown')).toBe(false);
    expect(resolveOutboundMentions(quotedFence, MEMBERS, 'markdown')).toBe(quotedFence);

    const nestedAndIndented = '    @Alex indented\n\n- 分工\n    - @Alex 请处理';
    expect(resolveOutboundMentions(nestedAndIndented, MEMBERS, 'markdown')).toBe(
      '    @Alex indented\n\n- 分工\n    - <at id="ou_alex"></at> 请处理',
    );
    expect(resolveOutboundMentions('@Alex`code` 和 @Alex', MEMBERS, 'markdown')).toBe(
      '@Alex`code` 和 <at id="ou_alex"></at>',
    );
  });

  it('protects emails, URLs, nested/escaped parens, mailto, urn, protocol-relative URLs, links, font boundaries, and existing at tags', () => {
    expect(
      resolveOutboundMentions(
        '[docs](https://example.test/foo(bar)/(@Alex)) @Alex',
        MEMBERS,
        'markdown',
      ),
    ).toBe('[docs](https://example.test/foo(bar)/(@Alex)) <at id="ou_alex"></at>');

    expect(
      resolveOutboundMentions(
        'https://example.test/foo(bar)/(@Alex) https://example.test/foo\\(bar\\)/@Alex @Alex',
        MEMBERS,
        'text',
      ),
    ).toBe(
      'https://example.test/foo(bar)/(@Alex) https://example.test/foo\\(bar\\)/@Alex <at user_id="ou_alex">Alex</at>',
    );

    expect(
      resolveOutboundMentions(
        '//example.test/@Alex mailto:@Alex mailto:user@Alex.com urn:example:@Alex user@Alex.com @Alex',
        MEMBERS,
        'markdown',
      ),
    ).toBe(
      '//example.test/@Alex mailto:@Alex mailto:user@Alex.com urn:example:@Alex user@Alex.com <at id="ou_alex"></at>',
    );

    expect(
      resolveOutboundMentions(
        '@Al[ex](https://example.test) [@Alex](https://example.test)@example.com @Alex',
        [{ memberId: 'ou_al', name: 'Al' }, ...MEMBERS],
        'markdown',
      ),
    ).toBe('@Al[ex](https://example.test) [@Alex](https://example.test)@example.com <at id="ou_alex"></at>');

    expect(
      resolveOutboundMentions(
        '<font color="red">@Al</font>ex <font color="red">@Alex</font>',
        [{ memberId: 'ou_al', name: 'Al' }, ...MEMBERS],
        'markdown',
      ),
    ).toBe('<font color="red">@Al</font>ex <font color="red"><at id="ou_alex"></at></font>');

    expect(
      resolveOutboundMentions(
        '<at id="ou_alex"></at> <at user_id="ou_alex">@Alex</at> @Bob',
        MEMBERS,
        'markdown',
      ),
    ).toBe('<at id="ou_alex"></at> <at user_id="ou_alex">@Alex</at> <at id="ou_bob"></at>');

    expect(resolveOutboundMentions('<at id="ou_alex"> @Bob', MEMBERS, 'markdown')).toBe(
      '<at id="ou_alex"> <at id="ou_bob"></at>',
    );
  });

  it('handles GFM table cells without padding while keeping ordinary paragraph pipes untouched', () => {
    const table = '| Link | Owner |\n|---|---|\n|https://example.test/@Alex|@Alex|\n\nfoo|@Alex';
    expect(resolveOutboundMentions(table, MEMBERS, 'markdown')).toBe(
      '| Link | Owner |\n|---|---|\n|https://example.test/@Alex|<at id="ou_alex"></at>|\n\nfoo|@Alex',
    );
  });

  it('paginates complete rosters, stops immediately when memberTotal exceeds budget, and fails closed on page errors', async () => {
    const listFull = vi
      .fn()
      .mockResolvedValueOnce({
        items: [{ memberId: 'ou_1', name: 'Alex' }],
        memberTotal: 2,
        nextPageToken: 'p2',
      })
      .mockResolvedValueOnce({
        items: [{ memberId: 'ou_2', name: 'Bob' }],
        memberTotal: 2,
        nextPageToken: null,
      });
    await expect(loadCompleteChatMembers(listFull)).resolves.toEqual([
      { memberId: 'ou_1', name: 'Alex' },
      { memberId: 'ou_2', name: 'Bob' },
    ]);
    expect(listFull).toHaveBeenCalledTimes(2);

    const listTooLarge = vi.fn().mockResolvedValueOnce({
      items: Array.from({ length: 100 }, (_, i) => ({ memberId: `ou_${i}`, name: `User${i}` })),
      memberTotal: 2500,
      nextPageToken: 'p2',
    });
    await expect(loadCompleteChatMembers(listTooLarge)).resolves.toBeNull();
    expect(listTooLarge).toHaveBeenCalledTimes(1);

    const listFailPage2 = vi
      .fn()
      .mockResolvedValueOnce({
        items: [{ memberId: 'ou_1', name: 'Alex' }],
        memberTotal: 2,
        nextPageToken: 'p2',
      })
      .mockRejectedValueOnce(new Error('rate limited'));
    await expect(loadCompleteChatMembers(listFailPage2)).resolves.toBeNull();
    expect(listFailPage2).toHaveBeenCalledTimes(2);
  });

  it('rejects unsafe member ids, escapes tag text in plain mode, and keeps at-tags atomic across card splits', () => {
    const members: OutboundMentionMember[] = [
      { memberId: 'ou_bad"><script>', name: 'Bad' },
      { memberId: 'ou_rd', name: 'R&D <Ops>' },
    ];
    expect(resolveOutboundMentions('@Bad @R&D <Ops>', members, 'text')).toBe(
      '@Bad <at user_id="ou_rd">R&amp;D &lt;Ops&gt;</at>',
    );
    expect(resolveOutboundMentions('@Bad @R&amp;D', [{ memberId: 'ou_rd', name: 'R&D' }, ...members], 'markdown')).toBe(
      '@Bad <at id="ou_rd"></at>',
    );

    const tag = '<at id="ou_alex_long_open_id_1234567890"></at>';
    const text = `${'a'.repeat(50)}${tag}${'b'.repeat(50)}`;
    for (let maxLen = 51; maxLen <= 50 + tag.length + 1; maxLen += 1) {
      const parts = splitMarkdownForCards(text, (chunk) => chunk.length <= maxLen);
      expect(parts.join('')).toBe(text);
      expect(parts.some((p) => p.includes(tag))).toBe(true);
      for (const part of parts) {
        expect(part.length).toBeLessThanOrEqual(maxLen);
      }
    }
  });

  it('keeps apostrophes inside protected URL spans in plain-text and markdown modes', () => {
    expect(
      resolveOutboundMentions("https://example.test/search?owner='@Alex'", MEMBERS, 'text'),
    ).toBe("https://example.test/search?owner='@Alex'");
    expect(
      hasOutboundMentionCandidate("https://example.test/search?owner='@Alex'", 'text'),
    ).toBe(false);
    expect(
      resolveOutboundMentions(
        "https://example.test/search?owner='@Alex' https://example.test/O'Reilly/@Alex 'https://example.test/search?owner='@Alex'' 'https://example.test/foo' @Alex",
        MEMBERS,
        'text',
      ),
    ).toBe(
      "https://example.test/search?owner='@Alex' https://example.test/O'Reilly/@Alex 'https://example.test/search?owner='@Alex'' 'https://example.test/foo' <at user_id=\"ou_alex\">Alex</at>",
    );
    expect(
      resolveOutboundMentions(
        "https://example.test/search?owner='@Alex' //example.test/search?owner='@Alex' urn:example:'@Alex' @Alex",
        MEMBERS,
        'markdown',
      ),
    ).toBe(
      "https://example.test/search?owner='@Alex' //example.test/search?owner='@Alex' urn:example:'@Alex' <at id=\"ou_alex\"></at>",
    );
    expect(
      hasOutboundMentionCandidate("//example.test/search?owner='@Alex'", 'markdown'),
    ).toBe(false);
  });

  it('decodes named HTML5 entities to their exact Unicode code points before matching member names', () => {
    const members: OutboundMentionMember[] = [
      { memberId: 'ou_ascii_dash', name: 'A-B' },
      { memberId: 'ou_unicode_hyphen', name: 'A\u2010B' },
      { memberId: 'ou_ascii_space', name: 'A B' },
      { memberId: 'ou_nbsp_space', name: 'A\u00A0B' },
      { memberId: 'ou_colon', name: 'A:B' },
      { memberId: 'ou_prop', name: 'A\u2237B' },
      { memberId: 'ou_alex', name: 'Alex' },
    ];
    expect(
      resolveOutboundMentions(
        '@A&hyphen;B @A&dash;B @A-B @A&nbsp;B @A B @A&Colon;B @A&colon;B @Alex&nbsp;请看',
        members,
        'markdown',
      ),
    ).toBe(
      '<at id="ou_unicode_hyphen"></at> <at id="ou_unicode_hyphen"></at> <at id="ou_ascii_dash"></at> <at id="ou_nbsp_space"></at> <at id="ou_ascii_space"></at> <at id="ou_prop"></at> <at id="ou_colon"></at> <at id="ou_alex"></at>&nbsp;请看',
    );

    const asciiOnly: OutboundMentionMember[] = [
      { memberId: 'ou_ascii_dash', name: 'A-B' },
      { memberId: 'ou_ascii_space', name: 'A B' },
      { memberId: 'ou_colon', name: 'A:B' },
    ];
    expect(
      resolveOutboundMentions('@A&hyphen;B @A&dash;B @A&nbsp;B @A&Colon;B', asciiOnly, 'markdown'),
    ).toBe('@A&hyphen;B @A&dash;B @A&nbsp;B @A&Colon;B');
  });

  it('resolves 2,000 shared-prefix members over 30KB text without quadratic stalls and preserves Greek final sigma semantics', () => {
    const largeRoster: OutboundMentionMember[] = Array.from({ length: 2000 }, (_, i) => ({
      memberId: `ou_${i}`,
      name: `Alex ${String(i).padStart(4, '0')}`,
    }));
    const repeatedText = '@Alex '.repeat(5000);
    const startMs = performance.now();
    const resolvedUnmatchedText = resolveOutboundMentions(repeatedText, largeRoster, 'text');
    const resolvedUnmatchedMarkdown = resolveOutboundMentions(repeatedText, largeRoster, 'markdown');
    const elapsedMs = performance.now() - startMs;
    expect(resolvedUnmatchedText).toBe(repeatedText);
    expect(resolvedUnmatchedMarkdown).toBe(repeatedText);
    expect(elapsedMs).toBeLessThan(500);

    const matchedTail = `${'@Alex '.repeat(4998)}@Alex 1999`;
    expect(resolveOutboundMentions(matchedTail, largeRoster, 'text')).toBe(
      `${'@Alex '.repeat(4998)}<at user_id="ou_1999">Alex 1999</at>`,
    );

    const greekRoster: OutboundMentionMember[] = [{ memberId: 'ou_greek', name: 'ΑΒΣ' }];
    expect(resolveOutboundMentions('@ΑΒΣ @αβς @αβσ', greekRoster, 'markdown')).toBe(
      '<at id="ou_greek"></at> <at id="ou_greek"></at> @αβσ',
    );
  });
});
