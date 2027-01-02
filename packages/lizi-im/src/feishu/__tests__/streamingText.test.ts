import fc from 'fast-check';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  patchCardRaw: vi.fn(),
  getAccountEpoch: vi.fn(() => 1),
  rearmAnchorToTrigger: vi.fn(),
  recallMessage: vi.fn(),
  sendCardRaw: vi.fn(),
  sendFile: vi.fn(),
  sendText: vi.fn(),
  uploadImage: vi.fn(),
  claimPatchableOpener: vi.fn((): string | null => null),
  advanceRoundAnchor: vi.fn(),
  claimRoundAnchor: vi.fn(),
  resolveGroupTopicReplyAnchor: vi.fn(),
  resolveMediaUrl: vi.fn((): string | null => null),
  logWarn: vi.fn(),
}));

vi.mock('../outbound.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../outbound.js')>()),
  ...mocks,
}));
vi.mock('../moduleScope.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../moduleScope.js')>()),
  getLog: () => ({ debug: vi.fn(), error: vi.fn(), warn: mocks.logWarn }),
  getHost: () => ({
    media: { resolveMediaUrl: mocks.resolveMediaUrl },
    paths: { feishuMediaDir: '/tmp/feishu-media' },
  }),
}));

import * as ownerGuard from '../ownerGuard.js';
import { splitMarkdownForCards } from '../cardSplit.js';
import { messages } from '../messages.js';
import {
  FEISHU_CARD_REQUEST_MAX_BYTES,
  patchMarkdown,
  start,
  startFeishuTurnCarrier,
  type FeishuStreamingDeps,
} from '../streamingText.js';

function markdownContent(card: unknown): string {
  return (card as { body: { elements: Array<{ content: string }> } }).body.elements[0].content;
}

function requestBytes(card: unknown): number {
  return Buffer.byteLength(JSON.stringify({ content: JSON.stringify(card) }), 'utf8');
}

type CardElement = { tag: string; content?: string; img_key?: string; elements?: CardElement[] };

function cardElements(card: unknown): CardElement[] {
  return (card as { body: { elements: CardElement[] } }).body.elements;
}

function cardMarkdown(card: unknown): string {
  return cardElements(card)
    .filter((element) => element.tag === 'markdown')
    .map((element) => element.content ?? '')
    .join('\n');
}

function deliveredCards(): unknown[] {
  return [
    ...mocks.patchCardRaw.mock.calls.map((call) => call[1]),
    ...mocks.sendCardRaw.mock.calls.slice(1).map((call) => call[1]),
  ];
}

describe('feishu streaming text', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getAccountEpoch.mockReturnValue(1);
    mocks.sendCardRaw.mockResolvedValueOnce({ messageId: 'om_stream' }).mockResolvedValue({ messageId: 'om_final' });
    mocks.patchCardRaw.mockResolvedValue(undefined);
    mocks.sendFile.mockResolvedValue({
      ok: true,
      messageId: 'om_primary_file',
    });
    mocks.sendText.mockResolvedValue({ messageId: 'om_fallback' });
    mocks.resolveMediaUrl.mockReturnValue(null);
  });

  it('updates the original card with the final answer without sending or recalling a message', async () => {
    const handle = await start('ou_owner');
    await handle.finalize('正常正文');

    expect(mocks.patchCardRaw).toHaveBeenCalledExactlyOnceWith('om_stream', expect.anything());
    expect(markdownContent(mocks.patchCardRaw.mock.calls[0][1])).toBe('正常正文');
    expect(mocks.sendCardRaw).toHaveBeenCalledTimes(1);
    expect(mocks.recallMessage).not.toHaveBeenCalled();
    expect(handle.messageId).toBe('om_stream');
  });

  it.each(['', ' \n '])('recalls an empty final %j without a placeholder', async (text) => {
    const handle = await start('ou_owner');
    await handle.finalize(text);
    await handle.finalize(text);
    expect(mocks.recallMessage).toHaveBeenCalledExactlyOnceWith('om_stream');
    expect(mocks.patchCardRaw).not.toHaveBeenCalled();
    expect(mocks.sendText).not.toHaveBeenCalled();
  });

  it('recalls an existing interaction/opener card when its final is empty', async () => {
    await patchMarkdown('om_opener', ' \n ');
    expect(mocks.recallMessage).toHaveBeenCalledWith('om_opener');
    expect(mocks.patchCardRaw).not.toHaveBeenCalled();
  });

  it('keeps attachment-only finals', async () => {
    mocks.uploadImage.mockResolvedValue('image_key');
    const handle = await start('ou_owner');
    handle.addExtraImageAbsPath?.('/tmp/image.png');
    await handle.finalize('');
    expect(mocks.uploadImage).toHaveBeenCalledWith('/tmp/image.png');
    expect(mocks.sendCardRaw).toHaveBeenCalledTimes(1);
    const card = mocks.patchCardRaw.mock.calls[0][1];
    expect(card.body.elements).toEqual([expect.objectContaining({ tag: 'img', img_key: 'image_key' })]);
    expect(mocks.recallMessage).not.toHaveBeenCalled();
  });

  it('delivers an oversized final in full across cards, keeping code blocks and tables whole', async () => {
    const handle = await start('ou_owner', 'working', { threadTs: 'om_root' });
    const codeLines = Array.from({ length: 1500 }, (_, i) => `const line${i} = "代码行";`);
    const tableRows = Array.from({ length: 1200 }, (_, i) => `| 行${i} | 一些内容 |`);
    const smallTables = Array.from(
      { length: 6 },
      (_, i) => `小表 ${i}\n\n| 名称 | 值 |\n| --- | --- |\n| k${i} | v${i} |`,
    );
    await handle.finalize(
      [
        '# 标题\n\n开头的说明。',
        ['```ts', ...codeLines, '```'].join('\n'),
        ['| 列一 | 列二 |', '| --- | --- |', ...tableRows].join('\n'),
        ...smallTables,
        '结尾的总结。',
      ].join('\n\n'),
    );

    const cards = deliveredCards();
    expect(cards.length).toBeGreaterThan(2);
    expect(mocks.patchCardRaw).toHaveBeenCalledExactlyOnceWith('om_stream', expect.anything());
    for (const call of mocks.sendCardRaw.mock.calls.slice(1)) {
      expect(call[2]).toEqual({ threadTs: 'om_root', advanceRound: false });
    }
    const texts = cards.map(cardMarkdown);
    for (const [index, card] of cards.entries()) {
      const text = texts[index];
      expect(requestBytes(card)).toBeLessThanOrEqual(FEISHU_CARD_REQUEST_MAX_BYTES);
      expect(text.split('\n').filter((line) => line === '| --- | --- |').length).toBeLessThanOrEqual(4);
      expect(text.split('\n').filter((line) => line.startsWith('```')).length % 2).toBe(0);
      const firstRow = text.split('\n').findIndex((line) => line.startsWith('| 行'));
      if (firstRow >= 0) {
        expect(text.split('\n').slice(firstRow - 2, firstRow)).toEqual(['| 列一 | 列二 |', '| --- | --- |']);
      }
      expect(text).toContain(messages.streaming.partNote(index + 1, cards.length));
    }
    const everything = texts.join('\n');
    expect(everything.split('\n').filter((line) => line.startsWith('const line'))).toEqual(codeLines);
    expect(everything.split('\n').filter((line) => line.startsWith('| 行'))).toEqual(tableRows);
    for (const piece of ['开头的说明。', '| k5 | v5 |', '结尾的总结。']) expect(everything).toContain(piece);
    expect(everything).not.toContain('桌面端');
    expect(mocks.sendText).not.toHaveBeenCalled();
  });

  it('delivers the full answer when a continuation starts with a long run of spaces', async () => {
    const text = 'x'.repeat(30_000) + ' '.repeat(11_000) + '尾'.repeat(9_000);
    const handle = await start('ou_owner');
    await handle.finalize(text);

    const cards = deliveredCards();
    for (const card of cards) expect(requestBytes(card)).toBeLessThanOrEqual(FEISHU_CARD_REQUEST_MAX_BYTES);
    expect(cards.map(markdownContent).join('')).toBe(text);
    expect(mocks.sendText).not.toHaveBeenCalled();
  });

  it('keeps trailing spaces and blank lines of a code block that is split across cards', async () => {
    const handle = await start('ou_owner');
    const codeLines = Array.from({ length: 1500 }, (_, i) => (i % 7 === 3 ? '' : `const line${i} = "代码行";  `));
    await handle.finalize(['```py', ...codeLines, '```'].join('\n'));

    const cards = deliveredCards();
    expect(cards.length).toBeGreaterThan(1);
    const received = cards.flatMap((card) => {
      const body = cardElements(card).find((element) => element.tag === 'markdown')?.content ?? '';
      return body.split('\n').slice(1, -1);
    });
    expect(received).toEqual(codeLines);
  });

  it('keeps the table header on every card when one row alone exceeds a card', async () => {
    const handle = await start('ou_owner');
    const header = '| 列一 | 列二 |';
    const separator = '| --- | --- |';
    await handle.finalize([header, separator, `| ${'很长的内容'.repeat(5000)} | 第二列 |`].join('\n'));

    const cards = deliveredCards();
    expect(cards.length).toBeGreaterThan(2);
    const bodies = cards.map((card) => cardElements(card).find((element) => element.tag === 'markdown')?.content ?? '');
    for (const [index, card] of cards.entries()) {
      expect(requestBytes(card)).toBeLessThanOrEqual(FEISHU_CARD_REQUEST_MAX_BYTES);
      expect(bodies[index].split('\n').slice(0, 2)).toEqual([header, separator]);
    }
    expect(bodies.join('').split('很').length - 1).toBe(5000);
    expect(bodies.at(-1)).toContain('第二列');
  });

  it('stops with a notice when a following card cannot be sent', async () => {
    const handle = await start('ou_owner');
    mocks.sendCardRaw.mockReset();
    mocks.sendCardRaw.mockRejectedValue(new Error('rate limited'));
    await handle.finalize(Array.from({ length: 4000 }, (_, i) => `第 ${i} 段内容，足够长。`).join('\n\n'));

    expect(mocks.patchCardRaw).toHaveBeenCalledTimes(1);
    expect(mocks.sendCardRaw).toHaveBeenCalledTimes(1);
    expect(mocks.sendText).toHaveBeenCalledExactlyOnceWith(
      'ou_owner',
      messages.streaming.continuationFailed,
      undefined,
    );
  });

  it('keeps the process record as a collapsed panel above the final answer', async () => {
    const handle = await start('ou_owner');
    await handle.finalize('正文', {
      process: { title: '过程记录 · 2 项 · 8s', lines: ['✓ 读取 a.ts', '✓ 搜索 foo'] },
    });

    const [panel, body] = cardElements(mocks.patchCardRaw.mock.calls[0][1]) as Array<
      CardElement & { expanded?: boolean; header?: { title: { content: string } }; elements?: CardElement[] }
    >;
    expect(panel.tag).toBe('collapsible_panel');
    expect(panel.expanded).toBe(false);
    expect(panel.header?.title.content).toBe('过程记录 · 2 项 · 8s');
    expect(panel.elements?.[0].content).toBe('✓ 读取 a.ts\n✓ 搜索 foo');
    expect(body).toEqual({ tag: 'markdown', content: '正文' });
  });

  it('renders a distinct expanded Card 2.0 plan panel during streaming and embeds it in the collapsed final process panel', async () => {
    vi.useFakeTimers();
    try {
      const handle = await start('ou_owner');
      const plan = {
        title: '1/3 · 运行逐户烘焙核对',
        items: [
          { content: '拉取 <PerfLab> 套件', status: 'completed' as const },
          { content: '运行 *逐户* 烘焙核对', status: 'in_progress' as const },
          { content: '归档快照与真机方案', status: 'pending' as const },
        ],
      };

      handle.replace('', { plan });
      await vi.advanceTimersByTimeAsync(1500);
      expect(mocks.patchCardRaw).toHaveBeenCalledTimes(1);
      const planOnlyEls = cardElements(mocks.patchCardRaw.mock.calls[0][1]) as Array<
        CardElement & {
          expanded?: boolean;
          border?: { color: string; corner_radius: string };
          header?: { title: { content: string }; background_color?: string };
          elements?: CardElement[];
        }
      >;
      expect(planOnlyEls).toHaveLength(1);
      expect(planOnlyEls[0]).toMatchObject({
        tag: 'collapsible_panel',
        expanded: true,
        border: { color: 'grey', corner_radius: '5px' },
        header: {
          title: { content: '1/3 · 运行逐户烘焙核对' },
          background_color: 'grey',
        },
      });
      expect(planOnlyEls[0]?.elements?.[0]?.content).toBe(
        [
          "<font color='grey'>✓ 拉取 &lt;PerfLab&gt; 套件</font>",
          '◉ **运行 ∗逐户∗ 烘焙核对**',
          '○ 归档快照与真机方案',
        ].join('\n'),
      );

      handle.replace('⚙️ 工作中 · 1 项 · 5s\n> ▸ 读取 snapshot.json', { plan });
      await vi.advanceTimersByTimeAsync(1500);
      expect(mocks.patchCardRaw).toHaveBeenCalledTimes(2);
      const runningEls = cardElements(mocks.patchCardRaw.mock.calls[1][1]) as Array<CardElement>;
      expect(runningEls.map((el) => el.tag)).toEqual(['collapsible_panel', 'markdown']);
      expect(runningEls[1]?.content).toBe('⚙️ 工作中 · 1 项 · 5s\n> ▸ 读取 snapshot.json');

      await handle.finalize('全部核对完成。', {
        process: {
          title: '过程记录 · 3/3 · 2 项 · 15s',
          lines: ['✓ 读取 snapshot.json', '✓ 运行 bash check.sh'],
          plan: {
            title: '3/3 · 归档快照与真机方案',
            items: [
              { content: '拉取 <PerfLab> 套件', status: 'completed' },
              { content: '运行 *逐户* 烘焙核对', status: 'completed' },
              { content: '归档快照与真机方案', status: 'completed' },
            ],
          },
        },
      });

      const [finalPanel, finalBody] = cardElements(mocks.patchCardRaw.mock.calls[2][1]) as Array<
        CardElement & { expanded?: boolean; header?: { title: { content: string } }; elements?: CardElement[] }
      >;
      expect(finalPanel.tag).toBe('collapsible_panel');
      expect(finalPanel.expanded).toBe(false);
      expect(finalPanel.header?.title.content).toBe('过程记录 · 3/3 · 2 项 · 15s');
      expect(finalPanel.elements?.map((el) => el.tag)).toEqual(['markdown', 'hr', 'markdown']);
      expect(finalPanel.elements?.[0]?.content).toContain("<font color='grey'>✓ 归档快照与真机方案</font>");
      expect(finalPanel.elements?.[2]?.content).toBe('✓ 读取 snapshot.json\n✓ 运行 bash check.sh');
      expect(finalBody).toEqual({ tag: 'markdown', content: '全部核对完成。' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the expanded plan panel on error/stop finalize even when body is empty', async () => {
    const handle = await start('ou_owner');
    await handle.finalize('', {
      plan: {
        title: '1/2 · 执行校验',
        items: [
          { content: '准备环境', status: 'completed' },
          { content: '执行校验', status: 'in_progress' },
        ],
      },
    });

    expect(mocks.recallMessage).not.toHaveBeenCalled();
    const els = cardElements(mocks.patchCardRaw.mock.calls[0][1]) as Array<
      CardElement & { expanded?: boolean; header?: { title: { content: string } } }
    >;
    expect(els).toHaveLength(1);
    expect(els[0]).toMatchObject({
      tag: 'collapsible_panel',
      expanded: true,
      header: { title: { content: '1/2 · 执行校验' } },
    });
  });

  it('keeps a plan-only successful finalize when the body is empty', async () => {
    const handle = await start('ou_owner');
    await handle.finalize('', {
      process: {
        title: '过程记录 · 1/1 · 2s',
        lines: [],
        plan: {
          title: '1/1 · 执行校验',
          items: [{ content: '执行校验', status: 'completed' }],
        },
      },
    });

    expect(mocks.recallMessage).not.toHaveBeenCalled();
    const els = cardElements(mocks.patchCardRaw.mock.calls[0][1]) as Array<
      CardElement & { expanded?: boolean; header?: { title: { content: string } } }
    >;
    expect(els[0]).toMatchObject({
      tag: 'collapsible_panel',
      expanded: false,
      header: { title: { content: '过程记录 · 1/1 · 2s' } },
    });
    expect(els).toHaveLength(1);
    expect(els[0]?.elements?.[0]?.content).toContain('✓ 执行校验');
  });

  it('sanitizes code fences, backticks, and double asterisks inside Feishu plan items per line', async () => {
    vi.useFakeTimers();
    try {
      const handle = await start('ou_owner');
      handle.replace('', {
        plan: {
          title: '1/3 · 检查 **diff**',
          items: [
            { content: '处理 ```sh 块与 `unpaired', status: 'completed' },
            { content: '运行 `pnpm test` 检查 **diff**', status: 'in_progress' },
            { content: '收尾 ```ts 片段', status: 'pending' },
          ],
        },
      });
      await vi.advanceTimersByTimeAsync(1500);
      const panel = cardElements(mocks.patchCardRaw.mock.calls[0][1])[0] as CardElement & {
        elements?: CardElement[];
      };
      expect(panel.elements?.[0]?.content).toBe(
        [
          "<font color='grey'>✓ 处理 '''sh 块与 'unpaired</font>",
          '◉ **运行 pnpm test 检查 ∗∗diff∗∗**',
          "○ 收尾 '''ts 片段",
        ].join('\n'),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('never overwrites a streaming card with blank markdown on empty replace or plan clear', async () => {
    vi.useFakeTimers();
    try {
      const handle = await start('ou_owner', '思考中…');
      handle.replace('');
      await vi.advanceTimersByTimeAsync(1500);
      expect(mocks.patchCardRaw).not.toHaveBeenCalled();

      handle.replace('', {
        plan: {
          title: '0/1 · 初始化',
          items: [{ content: '初始化', status: 'in_progress' }],
        },
      });
      await vi.advanceTimersByTimeAsync(1500);
      expect(mocks.patchCardRaw).toHaveBeenCalledTimes(1);

      handle.replace('', { plan: null });
      await vi.advanceTimersByTimeAsync(1500);
      expect(mocks.patchCardRaw).toHaveBeenCalledTimes(2);
      const clearedEls = cardElements(mocks.patchCardRaw.mock.calls[1][1]);
      expect(clearedEls).toEqual([{ tag: 'markdown', content: '思考中…' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('degrades an oversized process record gracefully instead of failing final answer delivery', async () => {
    const handle = await start('ou_owner');
    const hugeLines = Array.from({ length: 60 }, (_, idx) => `✓ 步骤 ${idx} ${'很长的工具参数内容'.repeat(25)}`);
    const hugePlanItems = Array.from({ length: 20 }, (_, idx) => ({
      content: `计划项 ${idx} ${'详细任务说明'.repeat(12)}`,
      status: 'completed' as const,
    }));
    await handle.finalize('最终结论已生成。', {
      process: {
        title: '过程记录 · 20/20 · 60 项 · 30s',
        lines: hugeLines,
        plan: {
          title: '20/20 · 收尾',
          items: hugePlanItems,
        },
      },
    });

    const cards = deliveredCards();
    expect(cards.length).toBeGreaterThanOrEqual(1);
    for (const card of cards) {
      expect(requestBytes(card)).toBeLessThanOrEqual(FEISHU_CARD_REQUEST_MAX_BYTES);
    }
    const allMarkdown = cards.map(cardMarkdown).join('\n');
    expect(allMarkdown).toContain('最终结论已生成。');
    expect(allMarkdown).not.toContain(messages.streaming.deliveryFailed);
  });

  it('shows the fitting head of an oversized intermediate frame and says the rest will follow', async () => {
    vi.useFakeTimers();
    try {
      const handle = await start('ou_owner');
      const longMarkdown = '| 列一 | 列二 |\n| --- | --- |\n| 很长的内容 | 更多内容 |'.repeat(1000);
      handle.append(longMarkdown);
      await vi.advanceTimersByTimeAsync(1500);

      expect(mocks.patchCardRaw).toHaveBeenCalledTimes(1);
      const card = mocks.patchCardRaw.mock.calls[0][1];
      expect(requestBytes(card)).toBeLessThanOrEqual(FEISHU_CARD_REQUEST_MAX_BYTES);
      expect(markdownContent(card).endsWith(messages.streaming.replyContinues)).toBe(true);
      expect(markdownContent(card).length).toBeGreaterThan(5000);
      expect(mocks.sendCardRaw).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it('delivers a file separately and updates the original card with its receipt', async () => {
    const handle = await start('ou_owner');
    await handle.finalize('[report.txt](xdt-file:///tmp/report.txt)');
    expect(mocks.sendFile).toHaveBeenCalledExactlyOnceWith('ou_owner', '/tmp/report.txt', 'report.txt', undefined);
    expect(mocks.patchCardRaw).toHaveBeenCalledExactlyOnceWith('om_stream', expect.anything());
    expect(markdownContent(mocks.patchCardRaw.mock.calls[0][1])).toBe(messages.streaming.fileSentDone(1));
    expect(mocks.sendCardRaw).toHaveBeenCalledTimes(1);
    expect(mocks.recallMessage).not.toHaveBeenCalled();
  });

  it('delivers an oversized inline preview once as the original file in its topic', async () => {
    const absPath = '/cindy-media/high-res.png';
    mocks.resolveMediaUrl.mockReturnValue(absPath);
    mocks.uploadImage.mockResolvedValue({ asFile: true });
    const handle = await start('ou_owner', 'working', { threadTs: 'om_root' });
    handle.addExtraImageAbsPath?.(absPath);
    await handle.finalize('![large](cindy-media://blobs/image.png)');
    expect(mocks.sendFile).toHaveBeenCalledExactlyOnceWith('ou_owner', absPath, undefined, { threadTs: 'om_root' });
    expect(cardMarkdown(deliveredCards()[0])).toBe(messages.streaming.fileSentDone(1));
  });

  it('does not claim delivery when an attachment exceeds the file limit', async () => {
    mocks.sendFile.mockResolvedValue({ ok: false, reason: 'TOO_LARGE' });
    const handle = await start('ou_owner');
    await handle.finalize('[large](xdt-file:///tmp/report.bin)');
    expect(cardMarkdown(deliveredCards()[0])).toBe(messages.streaming.deliveryFailed);
  });

  it('sends images that overflow one card in following cards', async () => {
    mocks.uploadImage.mockImplementation(async (path: string) => `${path}-${'x'.repeat(128)}`);
    const handle = await start('ou_owner');
    for (let i = 0; i < 200; i++) handle.addExtraImageAbsPath?.(`/tmp/${i}.png`);
    await handle.finalize('正文');

    const cards = deliveredCards();
    expect(cards.length).toBeGreaterThan(1);
    for (const card of cards) expect(requestBytes(card)).toBeLessThanOrEqual(FEISHU_CARD_REQUEST_MAX_BYTES);
    expect(markdownContent(cards[0])).toBe('正文');
    const imageKeys = cards.flatMap((card) =>
      cardElements(card).filter((element) => element.tag === 'img').map((element) => element.img_key),
    );
    expect(imageKeys).toHaveLength(200);
    expect(new Set(imageKeys).size).toBe(200);
  });

  it('does not recreate an answer when an unknown edit is followed by a refusal', async () => {
    const handle = await start('ou_owner');
    mocks.patchCardRaw.mockRejectedValueOnce(new Error('lost'))
      .mockRejectedValueOnce(Object.assign(new Error('refused'), { code: 'FEISHU_PATCH_REJECTED' }));
    expect(await handle.finalizeDelivered!('answer')).toBe(false);
    expect(mocks.sendCardRaw).toHaveBeenCalledOnce();
    expect(mocks.sendText).toHaveBeenCalledOnce();
  });

  it('keeps confirmed body on the original card when removing the progress header is rejected', async () => {
    const handle = await start('ou_owner');
    handle.replace('working\n\nanswer', { progressBody: 'answer' });
    await vi.waitFor(() => expect(mocks.patchCardRaw).toHaveBeenCalledOnce(), { timeout: 3500 });
    mocks.patchCardRaw.mockRejectedValueOnce(Object.assign(new Error('refused'), { code: 'FEISHU_PATCH_REJECTED' }));
    expect(await handle.finalizeDelivered!('answer')).toBe(true);
    expect(mocks.sendCardRaw).toHaveBeenCalledOnce();
    expect(mocks.sendText).not.toHaveBeenCalled();
  });

  describe('terminal plan evidence', () => {
    const pending = { title: 'Work', items: [{ content: 'Check', status: 'pending' }] } as const;
    const done = { title: 'Work', items: [{ content: 'Check', status: 'completed' }] } as const;
    const rejected = Object.assign(new Error('refused'), { code: 'FEISHU_PATCH_REJECTED' });

    it.each([
      { previous: undefined, terminal: { plan: done }, confirmed: false },
      { previous: pending, terminal: { plan: done }, confirmed: false },
      { previous: pending, terminal: { process: { title: 'Record', lines: [], plan: done } }, confirmed: false },
      { previous: done, terminal: { plan: done }, confirmed: true },
      { previous: done, terminal: { process: { title: 'Record', lines: [], plan: done } }, confirmed: true },
      { previous: done, terminal: {}, confirmed: false },
    ])('checks the visible plan after a refused final patch: %j', async ({ previous, terminal, confirmed }) => {
      vi.useFakeTimers();
      try {
        const handle = await start('ou_owner', 'waiting', { verifyDirectReply: async () => true });
        handle.replace('working\n\nanswer', { progressBody: 'answer', plan: previous });
        await vi.advanceTimersByTimeAsync(1500);
        expect(mocks.patchCardRaw).toHaveBeenCalledOnce();
        expect(cardMarkdown(mocks.patchCardRaw.mock.calls[0][1])).toContain('answer');
        mocks.patchCardRaw.mockRejectedValueOnce(rejected);
        expect(await handle.finalizeDelivered!('answer', terminal)).toBe(confirmed);
        expect(await handle.finalizeDelivered!('answer', terminal)).toBe(false);
        expect(mocks.patchCardRaw).toHaveBeenCalledTimes(2);
        expect(mocks.sendCardRaw).toHaveBeenCalledOnce();
        expect(mocks.sendText).toHaveBeenCalledTimes(confirmed ? 0 : 1);
      } finally { vi.useRealTimers(); }
    });

    it.each([true, false])('deduplicates only an identical plan-only card (same: %s)', async same => {
      vi.useFakeTimers();
      try {
        const handle = await start('ou_owner');
        handle.replace('', { plan: same ? done : pending });
        await vi.advanceTimersByTimeAsync(1500);
        mocks.patchCardRaw.mockRejectedValueOnce(rejected);
        expect(await handle.finalizeDelivered!('', { plan: done })).toBe(true);
        expect(mocks.sendCardRaw).toHaveBeenCalledTimes(same ? 1 : 2);
        const visible = same ? mocks.patchCardRaw.mock.calls[0][1] : mocks.sendCardRaw.mock.calls[1][1];
        expect(JSON.stringify(visible)).toContain('✓ Check');
        expect(mocks.sendText).not.toHaveBeenCalled();
      } finally { vi.useRealTimers(); }
    });

    it.each([rejected, new Error('lost')])('retains only acknowledged plan changes after %s', async error => {
      vi.useFakeTimers();
      try {
        const handle = await start('ou_owner');
        handle.replace('answer', { plan: done });
        await vi.advanceTimersByTimeAsync(1500);
        mocks.patchCardRaw.mockRejectedValueOnce(error).mockRejectedValueOnce(rejected);
        handle.replace('answer', { plan: pending });
        await vi.advanceTimersByTimeAsync(1500);
        expect(await handle.finalizeDelivered!('answer', { plan: done })).toBe(error === rejected);
        expect(mocks.sendCardRaw).toHaveBeenCalledOnce();
        expect(mocks.sendText).toHaveBeenCalledTimes(error === rejected ? 0 : 1);
      } finally { vi.useRealTimers(); }
    });
  });

  it('does not treat draft paragraphs as a progress header', async () => {
    const handle = await start('ou_owner');
    handle.replace('draft\n\nanswer');
    await vi.waitFor(() => expect(mocks.patchCardRaw).toHaveBeenCalledOnce(), { timeout: 3500 });
    mocks.patchCardRaw.mockRejectedValueOnce(Object.assign(new Error('refused'), { code: 'FEISHU_PATCH_REJECTED' }));
    expect(await handle.finalizeDelivered!('answer')).toBe(true);
    expect(mocks.sendCardRaw).toHaveBeenCalledTimes(2);
    expect(markdownContent(mocks.sendCardRaw.mock.calls[1][1])).toBe('answer');
  });

  it.each([true, false])('keeps unresolved edits on the original card after a refusal (first acknowledged: %s)', async first => {
    vi.useFakeTimers();
    try {
      const handle = await start('ou_owner');
      let visible = '';
      mocks.patchCardRaw.mockImplementationOnce(async (_id, card) => {
        visible = markdownContent(card);
        if (!first) throw new Error('lost');
      }).mockImplementationOnce(async (_id, card) => {
        if (first) visible = markdownContent(card);
        throw new Error('lost');
      }).mockRejectedValueOnce(Object.assign(new Error('refused'), { code: 'FEISHU_PATCH_REJECTED' }));
      handle.replace('answer');
      await vi.advanceTimersByTimeAsync(1500);
      handle.replace('answer draft');
      await vi.advanceTimersByTimeAsync(1500);
      expect(await handle.finalizeDelivered!('answer')).toBe(false);
      expect(visible).toBe(first ? 'answer draft' : 'answer');
      expect(mocks.patchCardRaw).toHaveBeenCalledTimes(3);
      expect(mocks.sendCardRaw).toHaveBeenCalledOnce();
      expect(mocks.sendText).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops an owner stream after rebinding even without a runner guard', async () => {
    const owner = vi.spyOn(ownerGuard, 'firstAllowed').mockReturnValue('ou_owner');
    try {
      const handle = await start('ou_owner');
      owner.mockReturnValue('ou_other');
      expect(await handle.finalizeDelivered!('secret')).toBe(false);
      expect(mocks.patchCardRaw).not.toHaveBeenCalled();
      expect(mocks.sendCardRaw).toHaveBeenCalledOnce();
      expect(mocks.sendText).not.toHaveBeenCalled();
    } finally {
      owner.mockRestore();
    }
  });

  it('never creates a second answer on an unknown patch receipt', async () => {
    const handle = await start('ou_owner');
    mocks.patchCardRaw.mockRejectedValue(new Error('response lost'));
    expect(await handle.finalizeDelivered!('answer')).toBe(false);
    expect(mocks.sendCardRaw).toHaveBeenCalledOnce();
    expect(mocks.patchCardRaw.mock.calls.map(call => call[0])).toEqual(['om_stream', 'om_stream']);
  });

  it('revalidates the direct reply before each following card', async () => {
    let active = true;
    const handle = await start('ou_owner', 'working', { verifyDirectReply: async () => active });
    mocks.patchCardRaw.mockImplementationOnce(async () => { active = false; });
    expect(await handle.finalizeDelivered!('a'.repeat(100_000))).toBe(false);
    expect(mocks.patchCardRaw).toHaveBeenCalledOnce();
    expect(mocks.sendCardRaw).toHaveBeenCalledOnce();
    expect(mocks.sendText).not.toHaveBeenCalled();
  });

  it('sends the full final only as a fallback when updating the original card fails', async () => {
    const handle = await start('ou_owner', 'working', { threadTs: 'om_root' });
    mocks.patchCardRaw.mockRejectedValueOnce(Object.assign(new Error('patch unavailable'), { code: 'FEISHU_PATCH_REJECTED' }));
    await handle.finalize('正文');
    await handle.finalize('正文');
    expect(mocks.patchCardRaw).toHaveBeenCalledExactlyOnceWith('om_stream', expect.anything());
    expect(mocks.sendCardRaw).toHaveBeenCalledTimes(2);
    expect(markdownContent(mocks.sendCardRaw.mock.calls[1][1])).toBe('正文');
    expect(mocks.sendCardRaw.mock.calls[1][2]).toEqual({ threadTs: 'om_root', advanceRound: false });
    expect(handle.messageId).toBe('om_final');
    expect(mocks.recallMessage).not.toHaveBeenCalled();
    expect(mocks.sendText).not.toHaveBeenCalled();
  });

  it('edits progress and then the final on the same card, only once', async () => {
    vi.useFakeTimers();
    try {
      const handle = await start('ou_owner', 'working', { threadTs: 'om_root' });
      handle.append('draft');
      await vi.advanceTimersByTimeAsync(1500);
      expect(markdownContent(mocks.patchCardRaw.mock.calls[0][1])).toBe('draft');
      handle.replace('pending draft');
      await handle.finalize('answer');
      await handle.finalize('answer');
      await vi.advanceTimersByTimeAsync(1500);
      expect(mocks.patchCardRaw).toHaveBeenCalledTimes(2);
      expect(mocks.patchCardRaw.mock.calls.map(([id]) => id)).toEqual(['om_stream', 'om_stream']);
      expect(markdownContent(mocks.patchCardRaw.mock.calls[1][1])).toBe('answer');
      expect(mocks.sendCardRaw).toHaveBeenCalledTimes(1);
      expect(mocks.recallMessage).not.toHaveBeenCalled();
      expect(handle.messageId).toBe('om_stream');
    } finally { vi.useRealTimers(); }
  });

  it('waits for an in-flight progress edit before writing the final answer', async () => {
    vi.useFakeTimers();
    try {
      let finishProgress!: () => void;
      mocks.patchCardRaw.mockImplementationOnce(() => new Promise<void>((resolve) => { finishProgress = resolve; }));
      const handle = await start('ou_owner');
      handle.append('draft');
      await vi.advanceTimersByTimeAsync(1500);
      const finished = handle.finalize('answer');
      expect(mocks.patchCardRaw).toHaveBeenCalledTimes(1);
      finishProgress();
      await finished;
      expect(mocks.patchCardRaw).toHaveBeenCalledTimes(2);
      expect(markdownContent(mocks.patchCardRaw.mock.calls[1][1])).toBe('answer');
      expect(mocks.sendCardRaw).toHaveBeenCalledTimes(1);
      expect(mocks.recallMessage).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('sends a result-only direct-message answer as one new message and no progress card', async () => {
    vi.useFakeTimers();
    try {
      const handle = await start('ou_owner', undefined, undefined, { resultOnly: true });
      expect(mocks.sendCardRaw).not.toHaveBeenCalled();
      handle.append('draft');
      await vi.advanceTimersByTimeAsync(1500);
      handle.replace('still working');
      await vi.advanceTimersByTimeAsync(1500);
      expect(mocks.sendCardRaw).not.toHaveBeenCalled();
      expect(mocks.patchCardRaw).not.toHaveBeenCalled();
      await handle.finalize('answer', { process: { title: '过程记录 · 1 项 · 3s', lines: ['✓ 查数据'] } });
      expect(mocks.sendCardRaw).toHaveBeenCalledTimes(1);
      expect(mocks.sendCardRaw.mock.calls[0][0]).toBe('ou_owner');
      expect(cardMarkdown(mocks.sendCardRaw.mock.calls[0][1])).toContain('answer');
      expect(JSON.stringify(mocks.sendCardRaw.mock.calls[0][1])).not.toMatch(/过程记录|查数据/);
      expect(mocks.patchCardRaw).not.toHaveBeenCalled();
      expect(mocks.recallMessage).not.toHaveBeenCalled();
      expect(handle.messageId).toBe('om_stream');
    } finally { vi.useRealTimers(); }
  });

  it('keeps the file and every result card on the original question', async () => {
    const replyTo = { messageId: 'om_first', replyInThread: false };
    mocks.advanceRoundAnchor.mockReturnValueOnce(replyTo);
    const handle = await start('g/oc_chat', undefined, undefined, { resultOnly: true });
    await handle.finalize('[report.txt](xdt-file:///tmp/report.txt)\n' + 'answer\n'.repeat(6000));
    expect(mocks.sendFile).toHaveBeenCalledExactlyOnceWith(
      'g/oc_chat', '/tmp/report.txt', 'report.txt', expect.objectContaining({ replyTo }),
    );
    expect(mocks.sendCardRaw.mock.calls.length).toBeGreaterThan(1);
    for (const call of mocks.sendCardRaw.mock.calls) expect(call[2]).toMatchObject({ replyTo });
  });

  it('sends nothing for an empty result-only final', async () => {
    const handle = await start('ou_owner', undefined, undefined, { resultOnly: true });
    await handle.finalize(' \n ');
    expect(mocks.sendCardRaw).not.toHaveBeenCalled();
    expect(mocks.recallMessage).not.toHaveBeenCalled();
    expect(mocks.sendText).not.toHaveBeenCalled();
  });

  it('omits standalone progress panels from result-only replies', async () => {
    const handle = await start('ou_owner', undefined, undefined, { resultOnly: true });
    await handle.finalize('Task stopped', {
      plan: { title: 'Work plan', items: [{ content: 'Read the file', status: 'in_progress' }] },
    });
    expect(mocks.sendCardRaw).toHaveBeenCalledTimes(1);
    const card = mocks.sendCardRaw.mock.calls[0][1];
    expect(cardMarkdown(card)).toContain('Task stopped');
    expect(JSON.stringify(card)).not.toMatch(/Work plan|Read the file/);
  });

  it('claims the round anchor up front and replies once in a result-only group turn', async () => {
    const handle = await start('g/oc_chat', 'working', undefined, { resultOnly: true });
    expect(mocks.advanceRoundAnchor).toHaveBeenCalledExactlyOnceWith('g/oc_chat');
    expect(mocks.sendCardRaw).not.toHaveBeenCalled();
    await handle.finalize('answer');
    expect(mocks.sendCardRaw).toHaveBeenCalledTimes(1);
    expect(mocks.sendCardRaw.mock.calls[0][0]).toBe('g/oc_chat');
    expect(mocks.sendCardRaw.mock.calls[0][2]).toMatchObject({ advanceRound: false });
    expect(mocks.patchCardRaw).not.toHaveBeenCalled();
  });

  it('sends only the scheduled final answer to its verified group topic', async () => {
    mocks.resolveGroupTopicReplyAnchor.mockResolvedValueOnce('om_verified');
    const verifyGroupTopic = vi.fn();
    const lane = 'g/oc_chat/omt_topic';
    const readTopicBindingCreatedAt = async () => 1;
    const handle = await start(lane, 'working', { verifyGroupTopic, readTopicBindingCreatedAt }, { resultOnly: true });
    expect(mocks.resolveGroupTopicReplyAnchor).toHaveBeenCalledExactlyOnceWith(lane, verifyGroupTopic, readTopicBindingCreatedAt);
    expect(mocks.advanceRoundAnchor).not.toHaveBeenCalled();
    handle.append('draft');
    expect(mocks.sendCardRaw).not.toHaveBeenCalled();
    await handle.finalize('answer');
    expect(mocks.sendCardRaw).toHaveBeenCalledExactlyOnceWith(lane, expect.anything(), {
      threadTs: 'feishu-topic:om_verified:omt_topic:oc_chat', assertCurrent: verifyGroupTopic, advanceRound: false,
    });
    expect(cardMarkdown(mocks.sendCardRaw.mock.calls[0][1])).toContain('answer');
  });

  it('does not start a result-only topic reply without a verified anchor', async () => {
    await expect(start('g/oc_chat/omt_topic', 'working', { verifyGroupTopic: vi.fn() }, { resultOnly: true }))
      .rejects.toThrow('CARD_SCHEDULE_TOPIC_UNAVAILABLE');
    expect(mocks.advanceRoundAnchor).not.toHaveBeenCalled();
    expect(mocks.sendCardRaw).not.toHaveBeenCalled();
  });

  it('answers a result-only topic as a new message and wraps up its opener card', async () => {
    mocks.claimPatchableOpener.mockReturnValueOnce('om_opener');
    const handle = await start('g/oc_chat/omt_topic', 'working', undefined, { resultOnly: true });
    handle.append('draft');
    await handle.finalize('answer');
    expect(mocks.sendCardRaw).toHaveBeenCalledTimes(1);
    expect(cardMarkdown(mocks.sendCardRaw.mock.calls[0][1])).toContain('answer');
    expect(mocks.patchCardRaw).toHaveBeenCalledExactlyOnceWith('om_opener', expect.anything());
    expect(markdownContent(mocks.patchCardRaw.mock.calls[0][1])).toBe(messages.streaming.answerBelow);
    expect(mocks.recallMessage).not.toHaveBeenCalled();
    expect(handle.messageId).toBe('om_stream');
  });

  it('puts a result-only answer on the opener card when the new message cannot be sent', async () => {
    mocks.claimPatchableOpener.mockReturnValueOnce('om_opener');
    mocks.sendCardRaw.mockReset().mockRejectedValue(new Error('send failed'));
    const handle = await start('g/oc_chat/omt_topic', 'working', undefined, { resultOnly: true });
    await handle.finalize('answer');
    expect(mocks.patchCardRaw).toHaveBeenCalledExactlyOnceWith('om_opener', expect.anything());
    expect(markdownContent(mocks.patchCardRaw.mock.calls[0][1])).toBe('answer');
  });

  it('keeps opener card fallback when result-only send fails with 230011 on a claimed opener', async () => {
    mocks.claimPatchableOpener.mockReturnValueOnce('om_opener');
    mocks.sendCardRaw.mockReset().mockRejectedValueOnce({ response: { status: 400, data: { code: 230011 } } });
    const handle = await start('g/oc_chat', 'working', undefined, { resultOnly: true });
    await handle.finalize('answer');
    expect(mocks.sendCardRaw).toHaveBeenCalledTimes(1);
    expect(mocks.patchCardRaw).toHaveBeenCalledExactlyOnceWith('om_opener', expect.anything());
    expect(markdownContent(mocks.patchCardRaw.mock.calls[0][1])).toBe('answer');
    expect(
      mocks.logWarn.mock.calls.some(([msg]) => String(msg).includes('result-only removed-question fallback')),
    ).toBe(false);
  });

  it.each([230011, 230110])(
    'falls back to the original group once when a result-only group question is removed (%i)',
    async (code) => {
      const replyTo = { messageId: 'om_q1', replyInThread: false };
      mocks.claimRoundAnchor.mockReturnValueOnce(replyTo);
      mocks.sendCardRaw
        .mockReset()
        .mockRejectedValueOnce(
          Object.assign(new Error('raw_error_detail_for_ou_user'), {
            response: { status: 400, data: { code, msg: 'raw_platform_detail' } },
          }),
        )
        .mockResolvedValueOnce({ messageId: 'om_group_reply' });
      const handle = await start('g/oc_chat', undefined, { turn: 'feishu-turn:1' }, { resultOnly: true });
      await handle.finalize('最终答复');
      expect(mocks.sendCardRaw).toHaveBeenCalledTimes(2);
      expect(mocks.sendCardRaw.mock.calls[0]?.[2]).toMatchObject({ replyTo, advanceRound: false });
      expect(mocks.sendCardRaw.mock.calls[1]?.[2]).toMatchObject({ replyTo: { chatId: 'oc_chat' }, advanceRound: false });
      expect(cardMarkdown(mocks.sendCardRaw.mock.calls[1]?.[1])).toContain('最终答复');
      expect(mocks.sendText).not.toHaveBeenCalled();
      expect(handle.messageId).toBe('om_group_reply');
      expect(mocks.logWarn).toHaveBeenCalledExactlyOnceWith(
        `[feishu/streamingText] result-only removed-question fallback stage=putFinalHead code=${code}`,
      );
      const logged = String(mocks.logWarn.mock.calls[0]?.[0] ?? '');
      for (const sensitive of ['raw_error_detail', 'raw_platform_detail', '最终答复', 'oc_chat', 'om_q1', 'ou_user']) {
        expect(logged).not.toContain(sensitive);
      }
    },
  );

  it('retries only once and sends the failure notice to the original group when the fallback post also fails', async () => {
    const replyTo = { messageId: 'om_q1', replyInThread: false };
    mocks.claimRoundAnchor.mockReturnValueOnce(replyTo);
    mocks.sendCardRaw
      .mockReset()
      .mockRejectedValueOnce({ response: { status: 400, data: { code: 230011 } } })
      .mockRejectedValueOnce(new Error('timeout'));
    const handle = await start('g/oc_chat', undefined, { turn: 'feishu-turn:1' }, { resultOnly: true });
    await handle.finalize('最终答复');
    expect(mocks.sendCardRaw).toHaveBeenCalledTimes(2);
    expect(mocks.sendCardRaw.mock.calls[1]?.[2]).toMatchObject({ replyTo: { chatId: 'oc_chat' }, advanceRound: false });
    expect(mocks.sendText).toHaveBeenCalledExactlyOnceWith(
      'g/oc_chat',
      messages.streaming.deliveryFailed,
      expect.objectContaining({ replyTo: { chatId: 'oc_chat' }, advanceRound: false }),
    );
  });

  it('delivers parallel attachments and split cards to the original group without duplicates when the question is removed', async () => {
    const replyTo = { messageId: 'om_q1', replyInThread: false };
    mocks.claimRoundAnchor.mockReturnValueOnce(replyTo);
    mocks.sendFile.mockImplementation(async (_userId: string, absPath: string, _name: string | undefined, opts?: { replyTo?: { messageId?: string; chatId?: string } }) => {
      if (opts?.replyTo?.messageId === 'om_q1') {
        return { ok: false, reason: 'SEND_REJECTED:230011' };
      }
      return { ok: true, messageId: `om_file_${absPath}` };
    });
    const handle = await start('g/oc_chat', undefined, { turn: 'feishu-turn:1' }, { resultOnly: true });
    await handle.finalize(
      '[a.txt](xdt-file:///tmp/a.txt)\n[b.txt](xdt-file:///tmp/b.txt)\n' + 'answer\n'.repeat(6000),
    );
    expect(mocks.sendFile).toHaveBeenCalledTimes(4);
    const fileCalls = mocks.sendFile.mock.calls.map((call) => ({
      absPath: call[1] as string,
      replyTo: (call[3] as { replyTo?: unknown } | undefined)?.replyTo,
    }));
    expect(fileCalls.filter((c) => c.absPath === '/tmp/a.txt').map((c) => c.replyTo)).toEqual([
      replyTo,
      { chatId: 'oc_chat' },
    ]);
    expect(fileCalls.filter((c) => c.absPath === '/tmp/b.txt').map((c) => c.replyTo)).toEqual([
      replyTo,
      { chatId: 'oc_chat' },
    ]);
    expect(mocks.sendCardRaw.mock.calls.length).toBeGreaterThan(1);
    for (const call of mocks.sendCardRaw.mock.calls) {
      expect(call[2]).toMatchObject({ replyTo: { chatId: 'oc_chat' }, advanceRound: false });
      expect(cardMarkdown(call[1])).not.toContain(messages.streaming.deliveryFailed);
    }
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(mocks.logWarn).toHaveBeenCalledExactlyOnceWith(
      '[feishu/streamingText] result-only removed-question fallback stage=sendFile code=230011',
    );
  });

  it('falls back to the original group for continuation cards when the question is recalled after the head card succeeds', async () => {
    const replyTo = { messageId: 'om_q1', replyInThread: false };
    mocks.claimRoundAnchor.mockReturnValueOnce(replyTo);
    let callIndex = 0;
    mocks.sendCardRaw.mockReset().mockImplementation(async (_userId: string, _card: unknown, opts?: { replyTo?: { messageId?: string; chatId?: string } }) => {
      callIndex += 1;
      if (callIndex === 1) return { messageId: 'om_head' };
      if (opts?.replyTo?.messageId === 'om_q1') {
        throw { response: { status: 400, data: { code: 230011 } } };
      }
      return { messageId: `om_part_${callIndex}` };
    });
    const handle = await start('g/oc_chat', undefined, { turn: 'feishu-turn:1' }, { resultOnly: true });
    await handle.finalize(Array.from({ length: 8000 }, (_, i) => `第 ${i} 行续卡正文。`).join('\n'));
    const replyTargets = mocks.sendCardRaw.mock.calls.map(
      (call) => (call[2] as { replyTo?: unknown } | undefined)?.replyTo,
    );
    expect(replyTargets.length).toBeGreaterThan(3);
    expect(replyTargets[0]).toEqual(replyTo);
    expect(replyTargets[1]).toEqual(replyTo);
    for (const target of replyTargets.slice(2)) {
      expect(target).toEqual({ chatId: 'oc_chat' });
    }
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(mocks.logWarn).toHaveBeenCalledExactlyOnceWith(
      '[feishu/streamingText] result-only removed-question fallback stage=sendFinalPart code=230011',
    );
  });

  it('falls back to the original group for sendNotice when the question is deleted after an unrelated head error', async () => {
    const replyTo = { messageId: 'om_q1', replyInThread: false };
    mocks.claimRoundAnchor.mockReturnValueOnce(replyTo);
    mocks.sendCardRaw.mockReset().mockRejectedValueOnce({ response: { status: 400, data: { code: 230050 } } });
    mocks.sendText
      .mockReset()
      .mockRejectedValueOnce({ response: { status: 400, data: { code: 230110 } } })
      .mockResolvedValueOnce({ messageId: 'om_notice_ok' });
    const handle = await start('g/oc_chat', undefined, { turn: 'feishu-turn:1' }, { resultOnly: true });
    await handle.finalize('最终答复');
    expect(mocks.sendCardRaw).toHaveBeenCalledTimes(1);
    expect(mocks.sendText).toHaveBeenCalledTimes(2);
    expect(mocks.sendText.mock.calls[0]?.[2]).toMatchObject({ replyTo, advanceRound: false });
    expect(mocks.sendText.mock.calls[1]?.[2]).toMatchObject({ replyTo: { chatId: 'oc_chat' }, advanceRound: false });
    const fallbackLogs = mocks.logWarn.mock.calls
      .map(([msg]) => String(msg))
      .filter((msg) => msg.includes('result-only removed-question fallback'));
    expect(fallbackLogs).toEqual([
      '[feishu/streamingText] result-only removed-question fallback stage=sendNotice code=230110',
    ]);
  });

  it.each([
    ['other business code', { response: { status: 400, data: { code: 230050 } } }],
    ['non-400 status', { response: { status: 503, data: { code: 230011 } } }],
    ['receipt message_id present', { response: { status: 400, data: { code: 230011, data: { message_id: 'om_uncertain' } } } }],
    ['ambiguous timeout', new Error('ETIMEDOUT')],
  ])('does not resend a result-only group answer on %s', async (_label, err) => {
    const replyTo = { messageId: 'om_q1', replyInThread: false };
    mocks.claimRoundAnchor.mockReturnValueOnce(replyTo);
    mocks.sendCardRaw.mockReset().mockRejectedValueOnce(err);
    const handle = await start('g/oc_chat', undefined, { turn: 'feishu-turn:1' }, { resultOnly: true });
    await handle.finalize('最终答复');
    expect(mocks.sendCardRaw).toHaveBeenCalledTimes(1);
    expect(mocks.sendCardRaw.mock.calls[0]?.[2]).toMatchObject({ replyTo, advanceRound: false });
    expect(mocks.sendText).toHaveBeenCalledExactlyOnceWith(
      'g/oc_chat',
      messages.streaming.deliveryFailed,
      expect.objectContaining({ replyTo, advanceRound: false }),
    );
    expect(
      mocks.logWarn.mock.calls.some(([msg]) => String(msg).includes('result-only removed-question fallback')),
    ).toBe(false);
  });

  it.each([
    ['ambiguous failure', { ok: false, reason: 'SEND_FAIL' }],
    ['other rejection code', { ok: false, reason: 'SEND_REJECTED:230050' }],
    ['rejected with messageId receipt', { ok: false, reason: 'SEND_REJECTED:230011', messageId: 'om_uncertain' }],
  ])('does not retry a result-only attachment on %s', async (_label, result) => {
    const replyTo = { messageId: 'om_q1', replyInThread: false };
    mocks.claimRoundAnchor.mockReturnValueOnce(replyTo);
    mocks.sendFile.mockResolvedValueOnce(result);
    const handle = await start('g/oc_chat', undefined, { turn: 'feishu-turn:1' }, { resultOnly: true });
    await handle.finalize('[a.txt](xdt-file:///tmp/a.txt)');
    expect(mocks.sendFile).toHaveBeenCalledTimes(1);
    expect(mocks.sendCardRaw).toHaveBeenCalledTimes(1);
    expect(mocks.sendCardRaw.mock.calls[0]?.[2]).toMatchObject({ replyTo, advanceRound: false });
    expect(
      mocks.logWarn.mock.calls.some(([msg]) => String(msg).includes('result-only removed-question fallback')),
    ).toBe(false);
  });

  it('does not fall back to the group after an account switch in result-only mode', async () => {
    const replyTo = { messageId: 'om_q1', replyInThread: false };
    mocks.claimRoundAnchor.mockReturnValueOnce(replyTo);
    mocks.sendCardRaw.mockReset().mockImplementationOnce(async () => {
      mocks.getAccountEpoch.mockReturnValue(2);
      throw { response: { status: 400, data: { code: 230011 } } };
    });
    const handle = await start('g/oc_chat', undefined, { turn: 'feishu-turn:1' }, { resultOnly: true });
    await handle.finalize('最终答复');
    expect(mocks.sendCardRaw).toHaveBeenCalledTimes(1);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(
      mocks.logWarn.mock.calls.some(([msg]) => String(msg).includes('result-only removed-question fallback')),
    ).toBe(false);
  });

  it('does not retry a result-only attachment after an account switch', async () => {
    const replyTo = { messageId: 'om_q1', replyInThread: false };
    mocks.claimRoundAnchor.mockReturnValueOnce(replyTo);
    mocks.sendFile.mockImplementationOnce(async () => {
      mocks.getAccountEpoch.mockReturnValue(2);
      return { ok: false, reason: 'SEND_REJECTED:230011' };
    });
    const handle = await start('g/oc_chat', undefined, { turn: 'feishu-turn:1' }, { resultOnly: true });
    await handle.finalize('[a.txt](xdt-file:///tmp/a.txt)');
    expect(mocks.sendFile).toHaveBeenCalledTimes(1);
    expect(mocks.sendCardRaw).not.toHaveBeenCalled();
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(
      mocks.logWarn.mock.calls.some(([msg]) => String(msg).includes('result-only removed-question fallback')),
    ).toBe(false);
  });

  it('still recalls an empty result-only opener', async () => {
    mocks.claimPatchableOpener.mockReturnValueOnce('om_opener');
    const handle = await start('g/oc_chat/omt_topic', 'working', undefined, { resultOnly: true });
    await handle.finalize('');
    expect(mocks.recallMessage).toHaveBeenCalledExactlyOnceWith('om_opener');
    expect(mocks.sendCardRaw).not.toHaveBeenCalled();
  });

  it('updates a claimed opener without recalling it or resetting its reply anchor', async () => {
    mocks.claimPatchableOpener.mockReturnValueOnce('om_opener');
    const handle = await start('g/oc_chat/omt_topic');
    await handle.finalize('answer');
    expect(mocks.patchCardRaw).toHaveBeenCalledExactlyOnceWith('om_opener', expect.anything());
    expect(markdownContent(mocks.patchCardRaw.mock.calls[0][1])).toBe('answer');
    expect(mocks.sendCardRaw).not.toHaveBeenCalled();
    expect(mocks.recallMessage).not.toHaveBeenCalled();
    expect(mocks.rearmAnchorToTrigger).not.toHaveBeenCalled();
    expect(handle.messageId).toBe('om_opener');
  });

  it('does not send a fallback through a replacement account after a failed final edit', async () => {
    const handle = await start('ou_owner');
    mocks.patchCardRaw.mockImplementationOnce(async () => {
      mocks.getAccountEpoch.mockReturnValue(2);
      throw new Error('old account disconnected');
    });
    await handle.finalize('answer');
    expect(mocks.sendCardRaw).toHaveBeenCalledTimes(1);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(mocks.recallMessage).not.toHaveBeenCalled();
  });

  it('does not send or recall through a replacement account after image upload', async () => {
    mocks.uploadImage.mockImplementation(async () => {
      mocks.getAccountEpoch.mockReturnValue(2);
      return 'img_old_account';
    });
    const handle = await start('ou_owner');
    handle.addExtraImageAbsPath?.('/tmp/image.png');
    await handle.finalize('answer');
    expect(mocks.sendCardRaw).toHaveBeenCalledTimes(1);
    expect(mocks.patchCardRaw).not.toHaveBeenCalled();
    expect(mocks.recallMessage).not.toHaveBeenCalled();
  });

  it('sends a delivery notice if both final editing and fallback delivery fail', async () => {
    mocks.patchCardRaw.mockRejectedValue(Object.assign(new Error('card patch unavailable'), { code: 'FEISHU_PATCH_REJECTED' }));
    const handle = await start('ou_owner');
    mocks.sendCardRaw.mockRejectedValueOnce(new Error('send unavailable'));
    await handle.finalize('正文');

    expect(mocks.sendText).toHaveBeenCalledWith(
      'ou_owner',
      messages.streaming.deliveryFailed,
      undefined,
    );
  });

  it('still finalizes a streaming card when an inline image upload throws', async () => {
    const absPath = '/cindy-media/missing.png';
    mocks.resolveMediaUrl.mockReturnValue(absPath);
    mocks.uploadImage.mockRejectedValue(new Error('file gone'));
    const handle = await start('g/oc_group/omt_topic');

    await expect(
      handle.finalize('终态正文 ![坏](xdt-image://blob/missing.png)'),
    ).resolves.toBeUndefined();

    expect(mocks.uploadImage).toHaveBeenCalledTimes(1);
    expect(mocks.sendCardRaw).toHaveBeenCalledTimes(1);
    expect(markdownContent(mocks.patchCardRaw.mock.calls[0][1])).toContain('终态正文');
    expect(mocks.recallMessage).not.toHaveBeenCalled();
  });

  it('coalesces intermediate card patches under single-flight while a patch hangs and preserves plan updates', async () => {
    vi.useFakeTimers();
    try {
      let releaseFirstPatch!: () => void;
      let active = 0;
      let maxActive = 0;
      let callCount = 0;
      mocks.patchCardRaw.mockImplementation(async () => {
        callCount += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        try {
          if (callCount === 1) {
            await new Promise<void>((resolve) => {
              releaseFirstPatch = resolve;
            });
          }
        } finally {
          active -= 1;
        }
      });

      const handle = await start('ou_owner');
      handle.replace('进度 1');
      await vi.advanceTimersByTimeAsync(1500);
      expect(mocks.patchCardRaw).toHaveBeenCalledTimes(1);

      const finalPlan = {
        title: '1/2 · 核对单飞',
        items: [
          { content: '收集状态', status: 'completed' as const },
          { content: '校验回执', status: 'in_progress' as const },
        ],
      };
      for (let i = 2; i <= 6; i += 1) {
        handle.replace(`进度 ${i}`, i === 6 ? { plan: finalPlan } : undefined);
        await vi.advanceTimersByTimeAsync(1500);
      }
      expect(mocks.patchCardRaw).toHaveBeenCalledTimes(1);
      expect(maxActive).toBe(1);

      releaseFirstPatch();
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.patchCardRaw).toHaveBeenCalledTimes(1);
      expect(maxActive).toBe(1);

      await vi.advanceTimersByTimeAsync(1500);
      expect(mocks.patchCardRaw).toHaveBeenCalledTimes(2);
      expect(maxActive).toBe(1);
      const trailingEls = cardElements(mocks.patchCardRaw.mock.calls[1][1]);
      expect(trailingEls.map((el) => el.tag)).toEqual(['collapsible_panel', 'markdown']);
      expect(trailingEls[1]?.content).toBe('进度 6');

      await vi.advanceTimersByTimeAsync(4500);
      expect(mocks.patchCardRaw).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never issues duplicate createCard calls when first-frame creation hangs and preserves bind scope on trailing updates', async () => {
    vi.useFakeTimers();
    try {
      let releaseCreate!: (id: string) => void;
      const created: unknown[] = [];
      const updated: Array<{ id: string; card: unknown }> = [];
      let inBoundScope = false;
      const observedScopes: boolean[] = [];
      const deps: FeishuStreamingDeps = {
        isCurrent: () => {
          observedScopes.push(inBoundScope);
          return true;
        },
        createCard: async (card) => {
          observedScopes.push(inBoundScope);
          created.push(card);
          return new Promise<string>((resolve) => {
            releaseCreate = resolve;
          });
        },
        updateCard: async (id, card) => {
          observedScopes.push(inBoundScope);
          updated.push({ id, card });
        },
        putFinalHead: async (_id, card) => {
          void card;
          return 'om_final';
        },
        sendFinalPart: async () => undefined,
        recallEmpty: async () => undefined,
        sendNotice: async () => undefined,
        log: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
        bind: (fn) => (...args) => {
          const prev = inBoundScope;
          inBoundScope = true;
          try {
            return fn(...args);
          } finally {
            inBoundScope = prev;
          }
        },
      };

      const carrier = startFeishuTurnCarrier(deps);
      carrier.replace('首帧 1');
      await vi.advanceTimersByTimeAsync(1500);
      expect(created).toHaveLength(1);

      carrier.replace('首帧 2');
      await vi.advanceTimersByTimeAsync(1500);
      carrier.replace('首帧 3');
      await vi.advanceTimersByTimeAsync(1500);
      expect(created).toHaveLength(1);

      releaseCreate('om_card_1');
      await vi.advanceTimersByTimeAsync(0);
      expect(created).toHaveLength(1);
      expect(updated).toEqual([]);

      await vi.advanceTimersByTimeAsync(1500);
      expect(created).toHaveLength(1);
      expect(updated).toHaveLength(1);
      expect(updated[0]?.id).toBe('om_card_1');
      expect(markdownContent(updated[0]?.card)).toBe('首帧 3');
      expect(observedScopes.length).toBeGreaterThan(0);
      expect(observedScopes.every(Boolean)).toBe(true);

      let rejectCreate!: (err: Error) => void;
      const failedCreates: string[] = [];
      let activeCreates = 0;
      let maxConcurrentCreates = 0;
      const failingCarrier = startFeishuTurnCarrier({
        ...deps,
        createCard: async (card) => {
          failedCreates.push(markdownContent(card));
          activeCreates += 1;
          maxConcurrentCreates = Math.max(maxConcurrentCreates, activeCreates);
          try {
            if (failedCreates.length === 1) {
              return await new Promise<string>((_resolve, reject) => {
                rejectCreate = reject;
              });
            }
            return 'om_card_recovered';
          } finally {
            activeCreates -= 1;
          }
        },
        updateCard: async () => undefined,
      });

      failingCarrier.replace('失败建卡 1');
      await vi.advanceTimersByTimeAsync(1500);
      failingCarrier.replace('失败建卡 2');
      await vi.advanceTimersByTimeAsync(1500);
      failingCarrier.replace('失败建卡 3');
      await vi.advanceTimersByTimeAsync(1500);
      expect(failedCreates).toEqual(['失败建卡 1']);

      rejectCreate(new Error('timeout'));
      await vi.advanceTimersByTimeAsync(0);
      expect(failedCreates).toEqual(['失败建卡 1']);
      expect(maxConcurrentCreates).toBe(1);

      await vi.advanceTimersByTimeAsync(1500);
      expect(failedCreates).toEqual(['失败建卡 1', '失败建卡 3']);
      expect(maxConcurrentCreates).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not spin after a failed intermediate patch and drains cleanly on finalize and close', async () => {
    vi.useFakeTimers();
    try {
      mocks.patchCardRaw.mockRejectedValueOnce(new Error('card deleted'));
      const handle = await start('ou_owner');
      handle.replace('失败帧');
      await vi.advanceTimersByTimeAsync(1500);
      expect(mocks.patchCardRaw).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(7500);
      expect(mocks.patchCardRaw).toHaveBeenCalledTimes(1);

      let releaseInFlight!: () => void;
      const patchContents: string[] = [];
      mocks.patchCardRaw.mockImplementation(async (_id: string, card: unknown) => {
        patchContents.push(markdownContent(card));
        if (patchContents.length === 1) {
          await new Promise<void>((resolve) => {
            releaseInFlight = resolve;
          });
        }
      });

      handle.replace('在途帧');
      await vi.advanceTimersByTimeAsync(1500);
      handle.replace('待合并 1');
      await vi.advanceTimersByTimeAsync(1500);
      handle.replace('待合并 2');
      await vi.advanceTimersByTimeAsync(1500);

      const finalPromise = handle.finalize('最终卡片');
      await vi.advanceTimersByTimeAsync(0);
      expect(patchContents).toEqual(['在途帧']);

      releaseInFlight();
      await finalPromise;
      await vi.advanceTimersByTimeAsync(4500);
      expect(patchContents).toEqual(['在途帧', '最终卡片']);
    } finally {
      vi.useRealTimers();
    }
  });
});

const propWord = fc.constantFrom('alpha', 'beta', '代码', '说明', 'x', 'yy', '数据', 'ok');
const propLine = (max: number) => fc.array(propWord, { minLength: 1, maxLength: max }).map((ws) => ws.join(' '));
const codeLineArb = fc.oneof(
  propLine(4),
  propLine(3).map((l) => `${l}  `),
  fc.constant(''),
  propLine(3).map((l) => `    ${l}`),
);
type PropBlock =
  | { kind: 'para'; lines: string[] }
  | { kind: 'code'; opener: string; closer: string; lines: string[] }
  | { kind: 'table'; header: string; separator: string; rows: string[] };
const blockArb: fc.Arbitrary<PropBlock> = fc.oneof(
  fc.array(propLine(5), { minLength: 1, maxLength: 4 }).map((lines) => ({ kind: 'para' as const, lines })),
  fc
    .tuple(
      fc.constantFrom(['```py', '```'], ['```', '```'], ['~~~', '~~~'], ['    ```ts', '    ```']),
      fc.array(codeLineArb, { minLength: 1, maxLength: 60 }),
    )
    .map(([[opener, closer], lines]) => ({ kind: 'code' as const, opener, closer, lines })),
  fc
    .array(fc.tuple(propLine(2), propLine(2)), { minLength: 1, maxLength: 20 })
    .map((cells) => ({
      kind: 'table' as const,
      header: '| 列一 | 列二 |',
      separator: '| --- | --- |',
      rows: cells.map(([a, b]) => `| ${a} | ${b} |`),
    })),
);
const renderBlock = (b: PropBlock) =>
  b.kind === 'para'
    ? b.lines.join('\n')
    : b.kind === 'code'
      ? [b.opener, ...b.lines, b.closer].join('\n')
      : [b.header, b.separator, ...b.rows].join('\n');

function readMarkdown(text: string) {
  const code: string[] = [];
  const rows: string[] = [];
  const words: string[] = [];
  let headerSeen = false;
  let rowsWithoutHeader = 0;
  let fence: string | null = null;
  for (const line of text.split('\n')) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1] ?? null;
    if (fence !== null) {
      if (marker !== null && line.trim() === fence) fence = null;
      else code.push(line);
    } else if (marker !== null) {
      fence = marker;
    } else if (line === '| 列一 | 列二 |' || line === '| --- | --- |') {
      headerSeen = true;
    } else if (line.startsWith('|')) {
      rows.push(line);
      if (!headerSeen) rowsWithoutHeader += 1;
    } else {
      headerSeen = false;
      words.push(...line.split(/\s+/).filter(Boolean));
    }
  }
  return { code, rows, words, rowsWithoutHeader, fenceOpenAtEnd: fence !== null };
}

describe('properties from fix history (feishu card split)', () => {
  it('keeps searching after a cut inside the first surrogate pair', () => {
    expect(splitMarkdownForCards('😀a', (chunk) => chunk.length <= 2)).toEqual(['😀', 'a']);
  });

  it('splitMarkdownForCards preserves code, table rows and prose across parts that each fit', () => {
    fc.assert(
      fc.property(fc.array(blockArb, { minLength: 1, maxLength: 8 }), fc.integer({ min: 100, max: 400 }), (blocks, limit) => {
        const text = blocks.map(renderBlock).join('\n\n');
        const parts = splitMarkdownForCards(text, (chunk) => chunk.length <= limit);
        for (const part of parts) expect(part.length).toBeLessThanOrEqual(limit);
        const original = readMarkdown(text);
        const read = parts.map(readMarkdown);
        expect(read.flatMap((r) => r.code)).toEqual(original.code);
        expect(read.flatMap((r) => r.rows)).toEqual(original.rows);
        expect(read.flatMap((r) => r.words)).toEqual(original.words);
        for (const r of read) {
          expect(r.rowsWithoutHeader).toBe(0);
          expect(r.fenceOpenAtEnd).toBe(false);
        }
      }),
      { seed: 0x9746, numRuns: 300 },
    );
  });

  it('every streamed and final card fits Feishu limits and the finals carry the whole answer', async () => {
    const bigAnswerArb = fc
      .tuple(fc.array(blockArb, { minLength: 1, maxLength: 6 }), fc.integer({ min: 1, max: 160 }))
      .map(([blocks, repeat]) => Array.from({ length: repeat }, () => blocks.map(renderBlock).join('\n\n')).join('\n\n'));
    vi.useFakeTimers();
    try {
      await fc.assert(
        fc.asyncProperty(bigAnswerArb, async (answer) => {
          vi.clearAllMocks();
          mocks.sendCardRaw.mockReset();
          mocks.sendCardRaw.mockResolvedValueOnce({ messageId: 'om_stream' }).mockResolvedValue({ messageId: 'om_final' });
          const handle = await start('ou_owner');
          handle.append(answer);
          await vi.advanceTimersByTimeAsync(1500);
          await handle.finalize(answer);
          const all = [...mocks.patchCardRaw.mock.calls.map((c) => c[1]), ...mocks.sendCardRaw.mock.calls.slice(1).map((c) => c[1])];
          for (const card of all) {
            expect(requestBytes(card)).toBeLessThanOrEqual(FEISHU_CARD_REQUEST_MAX_BYTES);
            expect(cardMarkdown(card).split('\n').filter((l) => l === '| --- | --- |').length).toBeLessThanOrEqual(4);
          }
          const finals = deliveredCards().slice(mocks.patchCardRaw.mock.calls.length - 1);
          const received = readMarkdown(finals.map(cardMarkdown).join('\n'));
          const original = readMarkdown(answer);
          expect(received.code).toEqual(original.code);
          expect(received.rows).toEqual(original.rows);
          expect(mocks.sendText).not.toHaveBeenCalled();
        }),
        { seed: 0x1160, numRuns: 25 },
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
