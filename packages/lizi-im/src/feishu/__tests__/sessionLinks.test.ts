import { describe, expect, it, vi } from 'vitest';

import {
  buildInteractiveCardV1,
  buildMarkdownCardV2,
  buildReplyCardV2,
} from '../cards.js';
import { createFeishuScope, registerDefaultScope, runInScope } from '../moduleScope.js';
import {
  rewriteCindySessionUrl,
  rewriteFeishuSessionLinks,
} from '../sessionLinks.js';
import { startFeishuTurnCarrier } from '../streamingText.js';

const CN_SHARE = 'https://share.cindy.com.cn';
const GLOBAL_SHARE = 'https://share.cindy.app';
const SAMPLE_SESSION = '907ecc33-bd84-403e-a33c-fdfd3ee5122f';
const SAMPLE_DEVICE = 'a686c74eef3b651ce42789a043161d2ae91283c1494ed3613ab9bfe807a0ae51';

describe('feishu session link rewriting', () => {
  it('rewrites whitelisted cindy:// and xdt-maker:// session links and rejects invalid targets', () => {
    expect(
      rewriteCindySessionUrl(`cindy://session/${SAMPLE_SESSION}?device=${SAMPLE_DEVICE}`, CN_SHARE),
    ).toBe(`${CN_SHARE}/open#session/${SAMPLE_SESSION}?device=${SAMPLE_DEVICE}`);
    expect(
      rewriteCindySessionUrl('xdt-maker://session/feishu_1%3A2?device=mac-1&message=msg_42', `${GLOBAL_SHARE}/`),
    ).toBe(`${GLOBAL_SHARE}/open#session/feishu_1%3A2?device=mac-1&message=msg_42`);

    for (const bad of [
      'https://github.com/makecindy/cindy/pull/17296',
      'cindy://settings/im-bot?group=cindy&app=feishu',
      'cindy://session/abc/extra',
      'cindy://session/../evil',
      'cindy://session/abc?redirect=https://evil.test',
      'cindy://session/abc?device=a&device=b',
      'cindy://session/abc#frag',
      'cindy://session/abc?message=\uD800',
      'javascript:alert(1)',
    ]) {
      expect(rewriteCindySessionUrl(bad, CN_SHARE), bad).toBeNull();
    }
    expect(rewriteCindySessionUrl(`cindy://session/${SAMPLE_SESSION}`, 'http://share.cindy.com.cn')).toBeNull();
    expect(rewriteCindySessionUrl(`cindy://session/${SAMPLE_SESSION}`, null)).toBeNull();
  });

  it('rewrites markdown and anchor session links while preserving code fences, nested labels, and https links', () => {
    const input = [
      `任务：[审查 Cindy PR #17296 (082ff39)](cindy://session/${SAMPLE_SESSION}?device=${SAMPLE_DEVICE})`,
      `嵌套：[PR [WIP] #1](<cindy://session/${SAMPLE_SESSION}> "打开")`,
      `HTML：<a href="cindy://session/${SAMPLE_SESSION}?message=m1">打开</a>`,
      '普通链接：[PR #17296](https://github.com/makecindy/cindy/pull/17296)',
      `行内代码：\`[行内](cindy://session/${SAMPLE_SESSION})\` 与 \`<a href="cindy://session/${SAMPLE_SESSION}">x</a>\``,
      `实体转义：<a href="cindy://session/${SAMPLE_SESSION}?device=d1&amp;message=m1">实体</a>`,
      `引号括号：[含括号](cindy://session/${SAMPLE_SESSION}?message=m%29tail) <a href='cindy://session/${SAMPLE_SESSION}?message=m%27x'>单引号</a>`,
      `非 href：<a data-href="cindy://session/${SAMPLE_SESSION}">忽略</a>`,
      '```md',
      `[代码块内不改写](cindy://session/${SAMPLE_SESSION})`,
      '```',
      '~~~md',
      `[波浪号代码块不改写](cindy://session/${SAMPLE_SESSION})`,
      '~~~',
      '````md',
      '```',
      `[四反引号嵌套不改写](cindy://session/${SAMPLE_SESSION})`,
      '```',
      '````',
      `围栏外继续改写：[外部](cindy://session/${SAMPLE_SESSION})`,
      '~~~',
      `[未闭合围栏不改写](cindy://session/${SAMPLE_SESSION})`,
    ].join('\n');

    const output = rewriteFeishuSessionLinks(input, CN_SHARE);
    expect(output).toContain(
      `[审查 Cindy PR #17296 (082ff39)](${CN_SHARE}/open#session/${SAMPLE_SESSION}?device=${SAMPLE_DEVICE})`,
    );
    expect(output).toContain(`[PR [WIP] #1](<${CN_SHARE}/open#session/${SAMPLE_SESSION}> "打开")`);
    expect(output).toContain(`<a href="${CN_SHARE}/open#session/${SAMPLE_SESSION}?message=m1">打开</a>`);
    expect(output).toContain('[PR #17296](https://github.com/makecindy/cindy/pull/17296)');
    expect(output).toContain(`\`[行内](cindy://session/${SAMPLE_SESSION})\``);
    expect(output).toContain(`\`<a href="cindy://session/${SAMPLE_SESSION}">x</a>\``);
    expect(output).toContain(`<a href="${CN_SHARE}/open#session/${SAMPLE_SESSION}?device=d1&amp;message=m1">实体</a>`);
    expect(output).toContain(`[含括号](${CN_SHARE}/open#session/${SAMPLE_SESSION}?message=m%29tail)`);
    expect(output).toContain(`<a href='${CN_SHARE}/open#session/${SAMPLE_SESSION}?message=m%27x'>单引号</a>`);
    expect(output).toContain(`<a data-href="cindy://session/${SAMPLE_SESSION}">忽略</a>`);
    expect(output).toContain(`[代码块内不改写](cindy://session/${SAMPLE_SESSION})`);
    expect(output).toContain(`[波浪号代码块不改写](cindy://session/${SAMPLE_SESSION})`);
    expect(output).toContain(`[四反引号嵌套不改写](cindy://session/${SAMPLE_SESSION})`);
    expect(output).toContain(`[外部](${CN_SHARE}/open#session/${SAMPLE_SESSION})`);
    expect(output).toContain(`[未闭合围栏不改写](cindy://session/${SAMPLE_SESSION})`);

    const adversarial = `${'<a '.repeat(20_000)}${'['.repeat(20_000)}cindy://session/${SAMPLE_SESSION}`;
    const started = performance.now();
    expect(rewriteFeishuSessionLinks(adversarial, CN_SHARE)).toBe(adversarial);
    expect(performance.now() - started).toBeLessThan(200);
  });

  it('rewrites session links inside v1, v2 markdown, mixed reply, and process panel cards via explicit or scoped shareBaseUrl', () => {
    const link = `[审查 Cindy PR #17296 (082ff39)](cindy://session/${SAMPLE_SESSION}?device=${SAMPLE_DEVICE})`;
    const expectedUrl = `${CN_SHARE}/open#session/${SAMPLE_SESSION}?device=${SAMPLE_DEVICE}`;

    const v1 = buildInteractiveCardV1({ body: link, buttons: [] }, CN_SHARE);
    expect(JSON.stringify(v1)).toContain(expectedUrl);

    const v2 = buildMarkdownCardV2(link, undefined, CN_SHARE);
    expect(JSON.stringify(v2)).toContain(expectedUrl);

    const mixed = buildReplyCardV2({
      text: `${link}\n![图](xdt-image://img-1)\n尾部 ${link}`,
      imageMap: new Map([['xdt-image://img-1', 'img_key_1']]),
      process: { title: '过程', lines: [`跳转 ${link}`] },
      shareBaseUrl: GLOBAL_SHARE,
    });
    const mixedJson = JSON.stringify(mixed);
    expect(mixedJson).toContain(`${GLOBAL_SHARE}/open#session/${SAMPLE_SESSION}?device=${SAMPLE_DEVICE}`);
    expect(mixedJson).not.toContain('cindy://session/');

    const scope = createFeishuScope({ host: null, shareBaseUrl: () => CN_SHARE });
    const scopedCard = runInScope(scope, () => buildMarkdownCardV2(link));
    expect(JSON.stringify(scopedCard)).toContain(expectedUrl);

    const unconfiguredScope = createFeishuScope({ host: null });
    const unchangedCard = runInScope(unconfiguredScope, () => buildMarkdownCardV2(link));
    expect(JSON.stringify(unchangedCard)).toContain(`cindy://session/${SAMPLE_SESSION}`);

    const cardWithCodeExamples = buildMarkdownCardV2(
      [
        `示例：\`[行内示例](cindy://session/${SAMPLE_SESSION})\``,
        `标签含代码：[\`任务\`](cindy://session/${SAMPLE_SESSION})`,
        '~~~md',
        `[波浪号示例](cindy://session/${SAMPLE_SESSION})`,
        '~~~',
      ].join('\n'),
      undefined,
      CN_SHARE,
    );
    const codeExamplesJson = JSON.stringify(cardWithCodeExamples);
    expect(codeExamplesJson).toContain(`[行内示例](cindy://session/${SAMPLE_SESSION})`);
    expect(codeExamplesJson).toContain(`[任务](${CN_SHARE}/open#session/${SAMPLE_SESSION})`);
    expect(codeExamplesJson).toContain(`[波浪号示例](cindy://session/${SAMPLE_SESSION})`);
  });

  it('keeps the plan panel and rewrites session links in progress and final process records', async () => {
    vi.useFakeTimers();
    try {
      const link = '[任务](cindy://session/' + SAMPLE_SESSION + ')';
      const rewritten = '[任务](' + CN_SHARE + '/open#session/' + SAMPLE_SESSION + ')';
      const progress = vi.fn(async (_card: unknown) => 'om_progress');
      const final = vi.fn(async (_id: string | null, _card: unknown) => 'om_final');
      const carrier = startFeishuTurnCarrier({
        isCurrent: () => true,
        createCard: progress,
        updateCard: async () => {},
        putFinalHead: final,
        sendFinalPart: async () => {},
        recallEmpty: async () => {},
        sendNotice: async () => {},
        log: { debug: () => {}, warn: () => {}, error: () => {} },
        shareBaseUrl: () => CN_SHARE,
      });
      const plan = { title: '0/1 · 检查', items: [{ content: '检查', status: 'in_progress' as const }] };
      carrier.replace(link, { plan });
      await vi.advanceTimersByTimeAsync(1500);
      expect(progress).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: { elements: [
        expect.objectContaining({ tag: 'collapsible_panel', expanded: true }),
        { tag: 'markdown', content: rewritten },
      ] } }));

      expect(await carrier.finalize(link, { process: { title: '过程记录', plan, lines: [link] } })).toBe(true);
      expect(final).toHaveBeenCalledExactlyOnceWith('om_progress', expect.objectContaining({ body: { elements: [
        expect.objectContaining({ tag: 'collapsible_panel', expanded: false, elements: [
          expect.objectContaining({ content: expect.stringContaining('检查') }),
          { tag: 'hr' },
          { tag: 'markdown', content: rewritten, text_size: 'notation' },
        ] }),
        { tag: 'markdown', content: rewritten },
      ] } }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('isolates startFeishuTurnCarrier from defaultScope and survives throwing shareBaseUrl getters', async () => {
    const link = `[任务](cindy://session/${SAMPLE_SESSION})`;
    const defaultScope = createFeishuScope({ host: null, shareBaseUrl: () => CN_SHARE });
    registerDefaultScope(defaultScope);

    const capturedWithoutOption: unknown[] = [];
    const carrierNoOpt = startFeishuTurnCarrier({
      isCurrent: () => true,
      createCard: async () => 'om_1',
      updateCard: async () => {},
      putFinalHead: async (_id, card) => {
        capturedWithoutOption.push(card);
        return 'om_1';
      },
      sendFinalPart: async () => {},
      recallEmpty: async () => {},
      sendNotice: async () => {},
      log: { debug: () => {}, warn: () => {}, error: () => {} },
    });
    expect(await carrierNoOpt.finalize(link)).toBe(true);
    expect(JSON.stringify(capturedWithoutOption[0])).toContain(`cindy://session/${SAMPLE_SESSION}`);
    expect(JSON.stringify(capturedWithoutOption[0])).not.toContain(`${CN_SHARE}/open#`);

    const capturedThrowing: unknown[] = [];
    const carrierThrowing = startFeishuTurnCarrier({
      isCurrent: () => true,
      createCard: async () => 'om_2',
      updateCard: async () => {},
      putFinalHead: async (_id, card) => {
        capturedThrowing.push(card);
        return 'om_2';
      },
      sendFinalPart: async () => {},
      recallEmpty: async () => {},
      sendNotice: async () => {},
      shareBaseUrl: () => {
        throw new Error('endpoints unavailable');
      },
      log: { debug: () => {}, warn: () => {}, error: () => {} },
    });
    expect(await carrierThrowing.finalize(link)).toBe(true);
    expect(JSON.stringify(capturedThrowing[0])).toContain(`cindy://session/${SAMPLE_SESSION}`);
  });
});
