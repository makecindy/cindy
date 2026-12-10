import { describe, expect, it, vi } from 'vitest';

import { applyCardKit, renderFeishuCard } from '../cardKit.js';

const SHARE_BASE = 'https://share.cindy.com.cn';
const SAMPLE_SESSION = '907ecc33-bd84-403e-a33c-fdfd3ee5122f';
const SAMPLE_DEVICE = 'a686c74eef3b651ce42789a043161d2ae91283c1494ed3613ab9bfe807a0ae51';

describe('feishu cardKit session link rewriting', () => {
  it('rewrites cindy://session links in renderFeishuCard markdown, i18n, status, and open_url buttons', () => {
    const link = `[PR #17296](cindy://session/${SAMPLE_SESSION}?device=${SAMPLE_DEVICE})`;
    const expected = `${SHARE_BASE}/open#session/${SAMPLE_SESSION}?device=${SAMPLE_DEVICE}`;

    const rendered = renderFeishuCard(
      {
        markdown: { text: link, i18n: { en_us: `Open ${link}` } },
        links: [
          { label: 'Open task', url: `cindy://session/${SAMPLE_SESSION}` },
          { label: 'GitHub', url: 'https://github.com/makecindy/cindy/pull/17296' },
        ],
      },
      'card-1',
      1,
      false,
      [],
      `Done ${link}`,
      SHARE_BASE,
    );
    const json = JSON.stringify(rendered);
    expect(json).toContain(`(${expected})`);
    expect(json).toContain(`"default_url":"${SHARE_BASE}/open#session/${SAMPLE_SESSION}"`);
    expect(json).toContain('"default_url":"https://github.com/makecindy/cindy/pull/17296"');
    expect(json).not.toContain('cindy://session/');
  });

  it('rewrites session links during CardKit create and stream updates using im.getShareBaseUrl', async () => {
    const calls: Array<{ path: string; method: string; data?: unknown }> = [];
    const callApi = vi.fn(async (args: { path: string; method: string; data?: unknown }) => {
      calls.push(args);
      if (args.path === '/open-apis/cardkit/v1/cards') return { data: { card_id: 'card_1' } };
      if (args.path === '/open-apis/im/v1/messages') return { data: { message_id: 'om_1', chat_id: 'oc_1' } };
      return { data: {} };
    });
    const im = { callApi, getShareBaseUrl: () => SHARE_BASE };
    const state = {};
    const link = `[任务](cindy://session/${SAMPLE_SESSION})`;
    const expected = `[任务](${SHARE_BASE}/open#session/${SAMPLE_SESSION})`;

    await applyCardKit(
      im,
      { chatId: 'oc_1' },
      state,
      {
        op: 'create',
        requestId: 'req-1',
        cardId: 'card-1',
        revision: 1,
        operationId: 'op-1',
        streaming: true,
        card: { markdown: link },
        expiresAt: Date.now() + 60_000,
      },
      async () => {},
      () => {},
      [],
      1,
    );

    await applyCardKit(
      im,
      { chatId: 'oc_1' },
      state,
      {
        op: 'stream',
        requestId: 'req-1',
        cardId: 'card-1',
        revision: 2,
        operationId: 'op-2',
        text: `更新 ${link}`,
      },
      async () => {},
      () => {},
      [],
      2,
    );

    expect(JSON.stringify(calls[0]?.data)).toContain(expected);
    expect(calls[2]?.data).toMatchObject({ content: `更新 ${expected}` });
  });
});
