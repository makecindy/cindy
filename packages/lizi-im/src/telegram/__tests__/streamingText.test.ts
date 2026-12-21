import { describe, expect, it, vi } from 'vitest';

import { TELEGRAM_PROGRESS_FRAME_MAX_CHARS } from '../progressFrame.js';
import {
  startTelegramProgressCarrier,
  startTelegramStreaming,
  startTelegramTurnCarrier,
  TELEGRAM_UPDATE_THROTTLE_MS,
  TelegramFinalUnconfirmedError,
  type TelegramStreamingDeps,
} from '../streamingText.js';

interface Harness {
  deps: TelegramStreamingDeps;
  calls: string[];
  sent: string[];
  reposted: string[];
  deleted: string[];
  uploadAnchors: string[];
}

function makeHarness(
  overrides: {
    editImpl?: (messageId: string, markdown: string) => Promise<void>;
    sendImpl?: (markdown: string) => Promise<string>;
    deleteImpl?: (messageId: string) => Promise<void>;
    chunk?: (text: string) => string[];
    extractImageUrls?: (markdown: string) => string[];
    sendFinalImpl?: (markdown: string, reuseReplyTarget: boolean) => Promise<string | null>;
    withoutRepost?: boolean;
  } = {},
): Harness {
  const calls: string[] = [];
  const sent: string[] = [];
  const reposted: string[] = [];
  const deleted: string[] = [];
  const uploadAnchors: string[] = [];
  let nextId = 1;
  const deps: TelegramStreamingDeps = {
    send: async (markdown) => {
      calls.push(`send:${markdown}`);
      sent.push(markdown);
      if (overrides.sendImpl) return overrides.sendImpl(markdown);
      return `msg-${nextId++}`;
    },
    edit: async (messageId, markdown) => {
      calls.push(`edit:${messageId}`);
      if (overrides.editImpl) return overrides.editImpl(messageId, markdown);
    },
    uploadImages: async (messageId, imageUrls) => {
      if (imageUrls.length > 0) {
        calls.push(`upload:${messageId}`);
        uploadAnchors.push(messageId);
      }
    },
    chunk: overrides.chunk ?? ((text) => [text]),
    extractImageUrls: overrides.extractImageUrls ?? (() => []),
    deleteMessage: async (messageId) => {
      calls.push(`delete:${messageId}`);
      deleted.push(messageId);
      if (overrides.deleteImpl) return overrides.deleteImpl(messageId);
    },
  };
  if (overrides.withoutRepost !== true) {
    deps.repost = async (markdown) => {
      calls.push(`repost:${markdown}`);
      reposted.push(markdown);
      if (overrides.sendImpl) return overrides.sendImpl(markdown);
      return `msg-${nextId++}`;
    };
  }
  if (overrides.sendFinalImpl) {
    deps.sendFinal = async (markdown, reuseReplyTarget) => {
      calls.push(`final:${markdown}:${reuseReplyTarget}`);
      return overrides.sendFinalImpl!(markdown, reuseReplyTarget);
    };
  }
  return { deps, calls, sent, reposted, deleted, uploadAnchors };
}

describe('telegram streaming finalize — 新鲜终稿与 Rich 降级', () => {
  it('replaces a cleared plan with a neutral progress frame and preserves ordinary empty silence', async () => {
    vi.useFakeTimers();
    const edit = vi.fn(async () => undefined);
    const h = makeHarness({ editImpl: edit });
    const handle = await startTelegramStreaming(h.deps);
    const plan = { title: '检查文件', items: [{ content: '检查文件', status: 'in_progress' as const }] };
    try {
      handle.replace('', { plan: null });
      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS);
      expect(h.calls).toEqual([]);
      handle.replace('检查文件', { plan });
      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS);
      handle.replace('');
      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS);
      expect(edit).not.toHaveBeenCalled();
      handle.replace('', { plan: null });
      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS);
      expect(edit).toHaveBeenCalledExactlyOnceWith('msg-1', '…');
      handle.replace('', { plan: null });
      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS);
      expect(edit).toHaveBeenCalledTimes(1);
    } finally {
      handle.close();
      vi.useRealTimers();
    }
  });

  it('clears a plan after its in-flight send completes and retries a failed clear', async () => {
    vi.useFakeTimers();
    let resolveSend!: (id: string) => void;
    const pendingSend = new Promise<string>((resolve) => { resolveSend = resolve; });
    const edit = vi.fn().mockRejectedValueOnce(new Error('edit failed')).mockResolvedValue(undefined);
    const h = makeHarness({ sendImpl: () => pendingSend, editImpl: edit });
    const handle = startTelegramTurnCarrier(h.deps);
    try {
      handle.replace('检查文件', {
        plan: { title: '检查文件', items: [{ content: '检查文件', status: 'in_progress' }] },
      });
      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS);
      handle.replace('', { plan: null });
      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS);
      resolveSend('msg-1');
      await Promise.resolve();
      await Promise.resolve();
      await handle.flush();
      handle.replace('', { plan: null });
      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS);
      expect(edit).toHaveBeenLastCalledWith('msg-1', '…');
      expect(edit).toHaveBeenCalledTimes(2);
      handle.close();
      handle.replace('已停止', { plan: null });
      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS);
      expect(edit).toHaveBeenCalledTimes(2);
    } finally {
      handle.close();
      vi.useRealTimers();
    }
  });

  it.each(['', ' \n\t '])('空终稿 %j 不发送消息，并撤掉已有过程消息', async (text) => {
    const h = makeHarness();
    const handle = await startTelegramStreaming(h.deps, '工作中');
    await handle.finalize(text);
    await handle.finalize(text);
    expect(h.calls).toEqual(['send:工作中', 'delete:msg-1']);
  });

  it('未建过程消息的空终稿没有任何出站动作', async () => {
    const h = makeHarness();
    const handle = await startTelegramStreaming(h.deps);
    await handle.finalize('');
    expect(h.calls).toEqual([]);
  });

  it('没有文字但有图片的终稿仍发送附件', async () => {
    const uploadImages = vi.fn(async () => undefined);
    const h = makeHarness();
    const handle = await startTelegramStreaming({ ...h.deps, uploadImages });
    handle.addExtraImageAbsPath!('/tmp/telegram-test-image.png');
    await handle.finalize('');
    expect(uploadImages).toHaveBeenCalledWith(
      expect.any(String),
      ['abs:/tmp/telegram-test-image.png'],
      expect.objectContaining({ startIndex: 0 }),
    );
    expect(h.reposted.join('')).not.toContain('空回复');
  });

  it('过程消息存在时终稿始终新发，随后才删除旧消息', async () => {
    const h = makeHarness();
    const handle = await startTelegramStreaming(h.deps, '⚙️ 工作中 · 3s');
    await handle.finalize('最终答案');

    expect(h.calls).toEqual([
      'send:⚙️ 工作中 · 3s',
      'repost:最终答案',
      'delete:msg-1',
    ]);
    expect(h.deleted).toEqual(['msg-1']);
  });

  it('不再依赖终稿 edit，即使 edit 会失败仍先发答案后删过程消息', async () => {
    const h = makeHarness({
      editImpl: async () => {
        throw new Error('must not edit final');
      },
    });
    const handle = await startTelegramStreaming(h.deps, '⚙️ 工作中 · 10m44s');

    await expect(handle.finalize('完整的最终答案')).resolves.toBeUndefined();

    expect(h.reposted).toEqual(['完整的最终答案']);
    expect(h.sent).not.toContain('完整的最终答案');
    expect(h.calls).toEqual([
      'send:⚙️ 工作中 · 10m44s',
      'repost:完整的最终答案',
      'delete:msg-1',
    ]);
    expect(h.deleted).toEqual(['msg-1']);
  });

  it('未提供 repost 时回落 send(兼容不关心回挂语义的调用方)', async () => {
    const h = makeHarness({
      withoutRepost: true,
    });
    const handle = await startTelegramStreaming(h.deps, '⚙️ 工作中 · 6s');

    await expect(handle.finalize('答案')).resolves.toBeUndefined();
    expect(h.sent).toContain('答案');
    expect(h.deleted).toEqual(['msg-1']);
  });

  it('新发失败时保留过程消息并抛出发送错误', async () => {
    const sendErr = new Error('sendMessage failed: 429');
    let sendCount = 0;
    const h = makeHarness({
      sendImpl: async () => {
        sendCount += 1;
        if (sendCount > 1) throw sendErr;
        return 'msg-1';
      },
    });
    const handle = await startTelegramStreaming(h.deps, '⚙️ 工作中 · 9m');

    await expect(handle.finalize('答案')).rejects.toBe(sendErr);
    expect(h.deleted).toEqual([]);
  });

  it('旧消息删不掉不影响已送达的答案', async () => {
    const h = makeHarness({
      deleteImpl: async () => {
        throw new Error("message can't be deleted");
      },
    });
    const handle = await startTelegramStreaming(h.deps, '⚙️ 工作中 · 2m');

    await expect(handle.finalize('答案')).resolves.toBeUndefined();
    expect(h.reposted).toContain('答案');
  });

  it('补送后受管图片锚定到新消息, 不挂在已删的过程消息上', async () => {
    const h = makeHarness({
      extractImageUrls: () => ['cindy-media://blobs/a.png'],
    });
    const handle = await startTelegramStreaming(h.deps, '⚙️ 工作中 · 1m');

    await handle.finalize('带图的答案');

    expect(h.uploadAnchors).toEqual(['msg-2']);
  });

  it('补送后剩余分段照常发出', async () => {
    const h = makeHarness({
      editImpl: async () => {
        throw new Error('429');
      },
      chunk: (text) => text.split('|'),
    });
    const handle = await startTelegramStreaming(h.deps, '⚙️ 工作中 · 5m');

    await handle.finalize('第一段|第二段|第三段');

    expect(h.reposted).toEqual(['第一段']);
    expect(h.sent).toEqual(['⚙️ 工作中 · 5m', '第二段', '第三段']);
  });

  it('分段中途失败后重试不重发任何已出站的段落', async () => {
    let failTail = true;
    const h = makeHarness({
      chunk: (text) => text.split('|'),
      sendImpl: async (markdown) => {
        if (markdown === '第二段' && failTail) throw new Error('sendMessage failed: 429');
        return 'msg-x';
      },
    });
    const handle = await startTelegramStreaming(h.deps, '⚙️ 工作中 · 8m');

    await expect(handle.finalize('第一段|第二段|第三段')).rejects.toThrow(/429/);
    expect(h.reposted).toEqual(['第一段']);

    failTail = false;
    await expect(handle.finalize('第一段|第二段|第三段')).rejects.toBeInstanceOf(
      TelegramFinalUnconfirmedError,
    );

    expect(h.reposted).toEqual(['第一段']);
    expect(h.sent).toEqual(['⚙️ 工作中 · 8m', '第二段', '第三段']);
  });

  it('分段被 Telegram 明确拒绝(4xx)时保留该段, 重试补齐不缺段', async () => {
    let rejectTail = true;
    const h = makeHarness({
      chunk: (text) => text.split('|'),
      sendImpl: async (markdown) => {
        if (markdown === '第二段' && rejectTail) {
          throw Object.assign(new Error('telegram sendMessage failed: 400 Bad Request'), {
            errorCode: 400,
          });
        }
        return 'msg-x';
      },
    });
    const handle = await startTelegramStreaming(h.deps, '⚙️ 工作中 · 5m');

    await expect(handle.finalize('第一段|第二段|第三段')).rejects.toThrow(/400/);

    rejectTail = false;
    await handle.finalize('第一段|第二段|第三段');

    expect(h.reposted).toEqual(['第一段']);
    expect(h.sent).toEqual(['⚙️ 工作中 · 5m', '第二段', '第二段', '第三段']);
  });

  it('429 是明确拒绝: 该段保留待重试, 不缺段', async () => {
    let flood = true;
    const h = makeHarness({
      chunk: (text) => text.split('|'),
      sendImpl: async (markdown) => {
        if (markdown === '第二段' && flood) {
          throw Object.assign(new Error('telegram sendMessage failed: 429'), { errorCode: 429 });
        }
        return 'msg-x';
      },
    });
    const handle = await startTelegramStreaming(h.deps, '⚙️ 工作中 · 7m');

    await expect(handle.finalize('第一段|第二段|第三段')).rejects.toThrow(/429/);
    flood = false;
    await handle.finalize('第一段|第二段|第三段');

    expect(h.sent).toEqual(['⚙️ 工作中 · 7m', '第二段', '第二段', '第三段']);
  });

  it('无 errorCode 的网络错误按回执未知处理(不重发, 避免整篇重复)', async () => {
    let broken = true;
    const h = makeHarness({
      chunk: (text) => text.split('|'),
      sendImpl: async (markdown) => {
        if (markdown === '第二段' && broken) throw new Error('fetch failed: ECONNRESET');
        return 'msg-x';
      },
    });
    const handle = await startTelegramStreaming(h.deps, '⚙️ 工作中 · 7m');

    await expect(handle.finalize('第一段|第二段|第三段')).rejects.toThrow(/ECONNRESET/);
    broken = false;
    await expect(handle.finalize('第一段|第二段|第三段')).rejects.toBeInstanceOf(
      TelegramFinalUnconfirmedError,
    );

    expect(h.sent).toEqual(['⚙️ 工作中 · 7m', '第二段', '第三段']);
  });

  it('首段未知回执时不重铸整条终稿, 重试只补后续分段', async () => {
    let broken = true;
    const h = makeHarness({
      chunk: (text) => text.split('|'),
      sendImpl: async (markdown) => {
        if (markdown === '第一段' && broken) throw new Error('socket hang up');
        return 'msg-x';
      },
    });
    const handle = await startTelegramStreaming(h.deps, '⚙️ 工作中 · 6m');

    await expect(handle.finalize('第一段|第二段')).rejects.toThrow(/socket hang up/);
    broken = false;
    const err = await handle.finalize('第一段|第二段').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TelegramFinalUnconfirmedError);
    expect((err as TelegramFinalUnconfirmedError).firstChunkConfirmed).toBe(false);

    expect(h.reposted).toEqual(['第一段']);
    expect(h.sent).toEqual(['⚙️ 工作中 · 6m', '第二段']);
  });

  it('首段被明确拒绝时保持未投递, 重试重发整条终稿', async () => {
    let rejected = true;
    const h = makeHarness({
      chunk: (text) => text.split('|'),
      sendImpl: async (markdown) => {
        if (markdown === '第一段' && rejected) {
          throw Object.assign(new Error('telegram failed: 400'), { errorCode: 400 });
        }
        return 'msg-x';
      },
    });
    const handle = await startTelegramStreaming(h.deps, '⚙️ 工作中 · 6m');

    await expect(handle.finalize('第一段|第二段')).rejects.toThrow(/400/);
    rejected = false;
    await handle.finalize('第一段|第二段');

    expect(h.reposted).toEqual(['第一段', '第一段']);
  });

  it('从未确认送达时不清理过程载体(既没答案也没现场是最坏结果)', async () => {
    const h = makeHarness({
      chunk: (text) => text.split('|'),
      sendImpl: async (markdown) => {
        if (markdown.startsWith('⚙️')) return 'carrier-msg';
        throw new Error('getaddrinfo ENOTFOUND api.telegram.org');
      },
    });
    const handle = await startTelegramStreaming(h.deps, '⚙️ 工作中 · 4m');

    await expect(handle.finalize('唯一的答案')).rejects.toThrow(/ENOTFOUND/);

    const err = await handle.finalize('唯一的答案').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TelegramFinalUnconfirmedError);
    expect((err as TelegramFinalUnconfirmedError).firstChunkConfirmed).toBe(false);
    expect(h.deleted).toEqual([]);
    expect(h.sent).toEqual(['⚙️ 工作中 · 4m']);
  });

  it('首段未确认时, 尾段成功也不清理载体(尾段证明不了首段送达)', async () => {
    let firstBroken = true;
    const h = makeHarness({
      chunk: (text) => text.split('|'),
      sendImpl: async (markdown) => {
        if (markdown.startsWith('⚙️')) return 'carrier-msg';
        if (markdown === '第一段' && firstBroken) {
          throw new Error('getaddrinfo ENOTFOUND api.telegram.org');
        }
        return 'msg-x';
      },
    });
    const handle = await startTelegramStreaming(h.deps, '⚙️ 工作中 · 9m');

    await expect(handle.finalize('第一段|第二段')).rejects.toThrow(/ENOTFOUND/);
    firstBroken = false;
    const err = await handle.finalize('第一段|第二段').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TelegramFinalUnconfirmedError);
    expect((err as TelegramFinalUnconfirmedError).firstChunkConfirmed).toBe(false);

    expect(h.sent).toContain('第二段');
    expect(h.deleted).toEqual([]);
  });

  it('首段未确认时暂停图片上传, 不把载体 id 当锚点', async () => {
    let broken = true;
    const h = makeHarness({
      extractImageUrls: () => ['cindy-media://blobs/a.png'],
      sendImpl: async (markdown) => {
        if (markdown.startsWith('⚙️')) return 'carrier-msg';
        if (broken) throw new Error('socket hang up');
        return 'final-msg';
      },
    });
    const handle = await startTelegramStreaming(h.deps, '⚙️ 工作中 · 3m');

    await expect(handle.finalize('带图的答案')).rejects.toThrow(/socket hang up/);
    await expect(handle.finalize('带图的答案')).rejects.toThrow(/unconfirmed/);
    expect(h.uploadAnchors).toEqual([]);
    expect(h.deleted).toEqual([]);
  });

  it('有未确认分段时不进 final-sent, 后续 finalize 仍能进来对账', async () => {
    let tailBroken = true;
    const h = makeHarness({
      chunk: (text) => text.split('|'),
      sendImpl: async (markdown) => {
        if (markdown === '第二段' && tailBroken) throw new Error('socket hang up');
        return markdown.startsWith('⚙️') ? 'carrier-msg' : 'final-msg';
      },
    });
    const handle = await startTelegramStreaming(h.deps, '⚙️ 工作中 · 5m');

    await expect(handle.finalize('第一段|第二段')).rejects.toThrow(/socket hang up/);
    tailBroken = false;

    const err = await handle.finalize('第一段|第二段').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TelegramFinalUnconfirmedError);
    expect((err as TelegramFinalUnconfirmedError).firstChunkConfirmed).toBe(true);
    expect((err as TelegramFinalUnconfirmedError).unconfirmedChunks).toEqual([1]);
    expect(h.deleted).toEqual([]);

    h.deps.extractImageUrls = () => ['cindy-media://blobs/x.png'];
    h.deps.uploadImages = async () => {
      throw new Error('probe: finalize body executed');
    };
    await expect(handle.finalize('第一段|第二段')).rejects.toThrow(/probe/);
    expect(h.sent.filter((t) => t === '第二段')).toHaveLength(1);
  });

  it('全部分段确认后正常进入 final-sent 并清理载体', async () => {
    const h = makeHarness({
      chunk: (text) => text.split('|'),
      sendImpl: async (markdown) =>
        markdown.startsWith('⚙️') ? 'carrier-msg' : 'final-msg',
    });
    const handle = await startTelegramStreaming(h.deps, '⚙️ 工作中 · 2m');

    await handle.finalize('第一段|第二段');
    expect(h.deleted).toEqual(['carrier-msg']);

    const sentBefore = h.sent.length;
    await handle.finalize('第一段|第二段');
    expect(h.sent).toHaveLength(sentBefore);
  });

  it('多批图片: 后批失败后重试从断点续传, 不重复已发附件', async () => {
    const uploaded: Array<{ start: number; count: number }> = [];
    let failSecondBatch = true;
    const h = makeHarness({ extractImageUrls: () => Array.from({ length: 15 }, (_, i) => `img-${i}`) });
    h.deps.uploadImages = async (_messageId, refs, opts) => {
      const start = opts?.startIndex ?? 0;
      uploaded.push({ start, count: refs.length - start });
      opts?.onProgress?.(Math.max(start, 10));
      if (failSecondBatch) {
        failSecondBatch = false;
        throw new Error('sendMediaGroup failed');
      }
    };
    const handle = await startTelegramStreaming(h.deps, '⚙️ 工作中 · 2m');

    await expect(handle.finalize('带图答案')).rejects.toThrow(/sendMediaGroup/);
    await handle.finalize('带图答案');

    expect(uploaded).toEqual([
      { start: 0, count: 15 },
      { start: 10, count: 5 },
    ]);
  });

  it('清理的是原始过程载体, 不是已经送达的终稿', async () => {
    const h = makeHarness({
      chunk: (text) => text.split('|'),
      sendImpl: async (markdown) =>
        markdown.startsWith('⚙️') ? 'carrier-msg' : 'final-msg',
    });
    const handle = await startTelegramStreaming(h.deps, '⚙️ 工作中 · 12m');
    const carrierId = handle.messageId;
    expect(carrierId).toBe('carrier-msg');

    await handle.finalize('第一段|第二段');

    expect(handle.messageId).not.toBe(carrierId);
    expect(h.deleted).toEqual([carrierId]);
    expect(h.deleted).not.toContain(handle.messageId);
  });

  it('尾段回执未知时保留载体: 重试跳过它, 但正文未完整确认', async () => {
    let failTail = true;
    const h = makeHarness({
      chunk: (text) => text.split('|'),
      sendImpl: async (markdown) => {
        if (markdown === '第二段' && failTail) throw new Error('sendMessage failed: 500');
        return markdown.startsWith('⚙️') ? 'carrier-msg' : 'final-msg';
      },
    });
    const handle = await startTelegramStreaming(h.deps, '⚙️ 工作中 · 12m');

    await expect(handle.finalize('第一段|第二段')).rejects.toThrow(/500/);
    failTail = false;
    const err = await handle.finalize('第一段|第二段').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TelegramFinalUnconfirmedError);
    expect((err as TelegramFinalUnconfirmedError).unconfirmedChunks).toEqual([1]);

    expect(h.sent.filter((t) => t === '第二段')).toHaveLength(1);
    expect(h.deleted).toEqual([]);
  });

  it('Rich 终稿新发成功时既不走 HTML 补送也不编辑过程消息', async () => {
    const sendFinal = vi.fn(async () => 'rich-2');
    const h = makeHarness();
    const handle = await startTelegramStreaming({ ...h.deps, sendFinal }, '⚙️ 工作中 · 4s');

    await handle.finalize('rich 定稿的答案');

    expect(sendFinal).toHaveBeenCalledWith('rich 定稿的答案', true);
    expect(h.sent).toEqual(['⚙️ 工作中 · 4s']);
    expect(h.reposted).toEqual([]);
    expect(h.deleted).toEqual(['msg-1']);
  });

  it('Rich 明确不可用时回落 HTML 补送，仍保持先发新后删旧', async () => {
    const sendFinal = vi.fn(async () => null);
    const h = makeHarness();
    const handle = await startTelegramStreaming({ ...h.deps, sendFinal }, '⚙️ 工作中 · 4s');

    await handle.finalize('降级后的答案');

    expect(sendFinal).toHaveBeenCalledWith('降级后的答案', true);
    expect(h.reposted).toEqual(['降级后的答案']);
    expect(h.deleted).toEqual(['msg-1']);
  });

  it('NO_REPLY 沉默仍然是撤掉占位, 不会误走补送', async () => {
    const h = makeHarness();
    const handle = await startTelegramStreaming(h.deps, '⚙️ 工作中 · 8s');

    await handle.finalize('NO_REPLY');

    expect(h.deleted).toEqual(['msg-1']);
    expect(h.sent).toEqual(['⚙️ 工作中 · 8s']);
  });

  it('NO_REPLY(惰性占位, 未建消息)零出站零删除 — 任何轮次一视同仁(all-turns)', async () => {
    const h = makeHarness();
    const handle = await startTelegramStreaming(h.deps);

    await handle.finalize('NO_REPLY');

    expect(h.sent).toEqual([]);
    expect(h.reposted).toEqual([]);
    expect(h.deleted).toEqual([]);
    expect(h.calls).toEqual([]);
    expect(handle.messageId).toBe('');
  });

  it('sendFinalChunk 区分过程载体与终稿分段，且仅在存在过程载体时首段复用回挂目标', async () => {
    const calls: Array<{ markdown: string; part: number; reuseReplyTarget: boolean | undefined }> = [];
    const h = makeHarness();
    const sendFinalChunk = vi.fn(async (markdown: string, part: number, reuseReplyTarget?: boolean) => {
      calls.push({ markdown, part, reuseReplyTarget });
      return `final-${part}`;
    });

    const withCarrier = await startTelegramStreaming(
      { ...h.deps, chunk: (text) => text.split('|'), sendFinalChunk },
      '⚙️ 工作中',
    );
    await withCarrier.finalize('第一段|第二段');
    expect(calls).toEqual([
      { markdown: '第一段', part: 0, reuseReplyTarget: true },
      { markdown: '第二段', part: 1, reuseReplyTarget: false },
    ]);
    expect(h.deleted).toEqual(['msg-1']);

    calls.length = 0;
    const h2 = makeHarness();
    const lazy = await startTelegramStreaming({ ...h2.deps, sendFinalChunk });
    await lazy.finalize('唯一答案');
    expect(calls).toEqual([{ markdown: '唯一答案', part: 0, reuseReplyTarget: false }]);
    expect(h2.deleted).toEqual([]);
  });
});

describe('startTelegramProgressCarrier(官方 bot 只驱动过程载体)', () => {
  it('与个人 handle 同一生命周期: 惰性首帧 send、尾沿节流后 edit, flush 跳过节流, close 后静默', async () => {
    vi.useFakeTimers();
    try {
      const calls: string[] = [];
      const carrier = startTelegramProgressCarrier({
        send: async (markdown) => {
          calls.push(`send:${markdown}`);
          return 'p-1';
        },
        edit: async (messageId, markdown) => {
          calls.push(`edit:${messageId}:${markdown}`);
        },
      });
      carrier.replace('   ');
      carrier.replace('NO_');
      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS);
      expect(calls).toEqual([]);

      carrier.replace('第一帧');
      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS);
      expect(calls).toEqual(['send:第一帧']);
      expect(carrier.messageId).toBe('p-1');

      carrier.replace('第二帧');
      await carrier.flush();
      expect(calls).toEqual(['send:第一帧', 'edit:p-1:第二帧']);

      carrier.close();
      carrier.replace('迟到');
      await carrier.flush();
      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS * 2);
      expect(calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('超过单帧上限后停止编辑(与个人 driver 同一常量)', async () => {
    vi.useFakeTimers();
    try {
      const edits: string[] = [];
      const carrier = startTelegramProgressCarrier({
        send: async () => 'p-1',
        edit: async (_id, markdown) => {
          edits.push(markdown);
        },
      });
      carrier.replace('a');
      await carrier.flush();
      carrier.replace('x'.repeat(TELEGRAM_PROGRESS_FRAME_MAX_CHARS + 1));
      await carrier.flush();
      expect(edits).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('telegram streaming single-flight coalescing', () => {
  it('在途 edit 长时间挂起期间的多次更新合并为尾沿单次最新编辑，绝不并发齐射', async () => {
    vi.useFakeTimers();
    try {
      let releaseFirstEdit!: () => void;
      let activeEdits = 0;
      let maxConcurrentEdits = 0;
      const editedTexts: string[] = [];
      let editCallCount = 0;

      const h = makeHarness({
        editImpl: async (_messageId, markdown) => {
          editCallCount += 1;
          activeEdits += 1;
          maxConcurrentEdits = Math.max(maxConcurrentEdits, activeEdits);
          editedTexts.push(markdown);
          try {
            if (editCallCount === 1) {
              await new Promise<void>((resolve) => {
                releaseFirstEdit = resolve;
              });
            }
          } finally {
            activeEdits -= 1;
          }
        },
      });
      const handle = await startTelegramStreaming(h.deps, '第 0 帧');

      handle.replace('第 1 帧');
      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS);
      expect(editedTexts).toEqual(['第 1 帧']);

      for (let i = 2; i <= 16; i += 1) {
        handle.replace(`第 ${i} 帧`);
        await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS);
      }
      expect(editedTexts).toEqual(['第 1 帧']);
      expect(maxConcurrentEdits).toBe(1);

      releaseFirstEdit();
      await vi.advanceTimersByTimeAsync(0);
      expect(editedTexts).toEqual(['第 1 帧']);
      expect(maxConcurrentEdits).toBe(1);

      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS);
      expect(editedTexts).toEqual(['第 1 帧', '第 16 帧']);
      expect(maxConcurrentEdits).toBe(1);

      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS * 3);
      expect(editedTexts).toEqual(['第 1 帧', '第 16 帧']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('首帧 send 挂起期间收到多次 replace 绝不发出重复 send，落盘后仅尾沿 edit 最新帧', async () => {
    vi.useFakeTimers();
    try {
      let releaseSend!: (id: string) => void;
      const sends: string[] = [];
      const edits: Array<{ id: string; text: string }> = [];
      const carrier = startTelegramProgressCarrier({
        send: async (markdown) => {
          sends.push(markdown);
          return new Promise<string>((resolve) => {
            releaseSend = resolve;
          });
        },
        edit: async (id, markdown) => {
          edits.push({ id, text: markdown });
        },
      });

      carrier.replace('首帧 1');
      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS);
      expect(sends).toEqual(['首帧 1']);

      carrier.replace('首帧 2');
      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS);
      carrier.replace('首帧 3');
      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS);
      expect(sends).toEqual(['首帧 1']);

      releaseSend('p-1');
      await vi.advanceTimersByTimeAsync(0);
      expect(sends).toEqual(['首帧 1']);
      expect(edits).toEqual([]);

      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS);
      expect(sends).toEqual(['首帧 1']);
      expect(edits).toEqual([{ id: 'p-1', text: '首帧 3' }]);

      let rejectFailedSend!: (err: Error) => void;
      const failedSends: string[] = [];
      let activeSends = 0;
      let maxConcurrentSends = 0;
      const failingCarrier = startTelegramProgressCarrier({
        send: async (markdown) => {
          failedSends.push(markdown);
          activeSends += 1;
          maxConcurrentSends = Math.max(maxConcurrentSends, activeSends);
          try {
            if (failedSends.length === 1) {
              return await new Promise<string>((_resolve, reject) => {
                rejectFailedSend = reject;
              });
            }
            return 'p-recovered';
          } finally {
            activeSends -= 1;
          }
        },
        edit: async () => undefined,
      });

      failingCarrier.replace('失败首帧 1');
      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS);
      failingCarrier.replace('失败首帧 2');
      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS);
      failingCarrier.replace('失败首帧 3');
      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS);
      expect(failedSends).toEqual(['失败首帧 1']);

      rejectFailedSend(new Error('network timeout'));
      await vi.advanceTimersByTimeAsync(0);
      expect(failedSends).toEqual(['失败首帧 1']);
      expect(maxConcurrentSends).toBe(1);

      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS);
      expect(failedSends).toEqual(['失败首帧 1', '失败首帧 3']);
      expect(maxConcurrentSends).toBe(1);
      expect(failingCarrier.messageId).toBe('p-recovered');
    } finally {
      vi.useRealTimers();
    }
  });

  it('中间 edit 失败且无后续更新时不自旋重刷，收到新更新才再次尝试', async () => {
    vi.useFakeTimers();
    try {
      const edits: string[] = [];
      let failNext = true;
      const carrier = startTelegramProgressCarrier({
        send: async () => 'p-1',
        edit: async (_id, markdown) => {
          edits.push(markdown);
          if (failNext) {
            failNext = false;
            throw Object.assign(new Error('Bad Request: message to edit not found'), {
              errorCode: 400,
            });
          }
        },
      });

      carrier.replace('首帧');
      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS);
      carrier.replace('失败帧');
      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS);
      expect(edits).toEqual(['失败帧']);

      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS * 5);
      expect(edits).toEqual(['失败帧']);

      carrier.replace('恢复帧');
      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS);
      expect(edits).toEqual(['失败帧', '恢复帧']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('并发 flush、finalize 与 close 在在途刷新挂起时保持单飞且不漏排空', async () => {
    vi.useFakeTimers();
    try {
      let releaseFirstEdit!: () => void;
      let active = 0;
      let maxActive = 0;
      const edits: string[] = [];
      let failSecond = true;
      const carrier = startTelegramProgressCarrier({
        send: async () => 'p-1',
        edit: async (_id, markdown) => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          edits.push(markdown);
          try {
            if (edits.length === 1) {
              await new Promise<void>((resolve) => {
                releaseFirstEdit = resolve;
              });
            } else if (failSecond) {
              failSecond = false;
              throw new Error('400 permanent');
            }
          } finally {
            active -= 1;
          }
        },
      });

      carrier.replace('首帧');
      await carrier.flush();

      carrier.replace('第 1 次编辑');
      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS);
      carrier.replace('第 2 次编辑');
      const flushA = carrier.flush();
      const flushB = carrier.flush();
      releaseFirstEdit();
      await Promise.all([flushA, flushB]);
      expect(edits).toEqual(['第 1 次编辑', '第 2 次编辑']);
      expect(maxActive).toBe(1);

      let releaseBeforeClose!: () => void;
      const closedEdits: string[] = [];
      const closingCarrier = startTelegramProgressCarrier({
        send: async () => 'p-2',
        edit: async (_id, markdown) => {
          closedEdits.push(markdown);
          if (closedEdits.length === 1) {
            await new Promise<void>((resolve) => {
              releaseBeforeClose = resolve;
            });
          }
        },
      });
      closingCarrier.replace('首帧');
      await closingCarrier.flush();
      closingCarrier.replace('关闭前在途');
      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS);
      closingCarrier.replace('关闭前脏帧');
      closingCarrier.close();
      releaseBeforeClose();
      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS * 3);
      expect(closedEdits).toEqual(['关闭前在途']);

      let releaseBeforeFinalize!: () => void;
      const finalizeOrder: string[] = [];
      const h = makeHarness({
        editImpl: async (_id, markdown) => {
          finalizeOrder.push(`edit:${markdown}`);
          if (markdown === '在途帧') {
            await new Promise<void>((resolve) => {
              releaseBeforeFinalize = resolve;
            });
          }
        },
        sendImpl: async (markdown) => {
          finalizeOrder.push(`send:${markdown}`);
          return markdown === '首帧' ? 'msg-1' : 'msg-2';
        },
      });
      const handle = await startTelegramStreaming(h.deps, '首帧');
      handle.replace('在途帧');
      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS);
      handle.replace('待合并帧 1');
      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS);
      handle.replace('待合并帧 2');
      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS);

      const finalPromise = handle.finalize('最终答案');
      await vi.advanceTimersByTimeAsync(0);
      expect(finalizeOrder).toEqual(['send:首帧', 'edit:在途帧']);

      releaseBeforeFinalize();
      await finalPromise;
      await vi.advanceTimersByTimeAsync(TELEGRAM_UPDATE_THROTTLE_MS * 3);
      expect(finalizeOrder).toEqual(['send:首帧', 'edit:在途帧', 'send:最终答案']);
    } finally {
      vi.useRealTimers();
    }
  });
});
