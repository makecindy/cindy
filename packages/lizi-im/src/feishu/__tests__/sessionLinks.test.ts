import { describe, expect, it, vi } from 'vitest';

import { startFeishuTurnCarrier } from '../streamingText.js';

describe('Feishu session links', () => {
  it.each(['cindy', 'xdt-maker'])('keeps the plan panel and preserves %s session links in progress and final process records', async scheme => {
    vi.useFakeTimers();
    try {
      const link = `[任务](${scheme}://session/task)`;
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
      });
      const plan = { title: '0/1 · 检查', items: [{ content: '检查', status: 'in_progress' as const }] };
      carrier.replace(link, { plan });
      await vi.advanceTimersByTimeAsync(1500);
      expect(progress).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: { elements: [
        expect.objectContaining({ tag: 'collapsible_panel', expanded: true }),
        { tag: 'markdown', content: link },
      ] } }));

      expect(await carrier.finalize(link, { process: { title: '过程记录', plan, lines: [link] } })).toBe(true);
      expect(final).toHaveBeenCalledExactlyOnceWith('om_progress', expect.objectContaining({ body: { elements: [
        expect.objectContaining({ tag: 'collapsible_panel', expanded: false, elements: [
          expect.objectContaining({ content: expect.stringContaining('检查') }),
          { tag: 'hr' },
          { tag: 'markdown', content: link, text_size: 'notation' },
        ] }),
        { tag: 'markdown', content: link },
      ] } }), 'confirmed');
    } finally {
      vi.useRealTimers();
    }
  });
});
