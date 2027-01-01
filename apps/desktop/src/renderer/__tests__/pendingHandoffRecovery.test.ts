import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as pendingHandoff from '@/state/pendingFirstMessage';

const STORAGE_KEY = 'xdt:pendingHandoffRecovery:v1';

class MemLocalStorage {
  store = new Map<string, string>();
  getItem(k: string): string | null {
    return this.store.has(k) ? (this.store.get(k) as string) : null;
  }
  setItem(k: string, v: string): void {
    this.store.set(k, v);
  }
  removeItem(k: string): void {
    this.store.delete(k);
  }
  clear(): void {
    this.store.clear();
  }
}

let memStorage: MemLocalStorage;

beforeEach(() => {
  memStorage = new MemLocalStorage();
  vi.stubGlobal('window', { localStorage: memStorage });
  vi.stubGlobal('localStorage', memStorage);
  pendingHandoff.__clearAllForTest();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function loadModule() {
  return pendingHandoff;
}

describe('可恢复副本的基本语义', () => {
  it('remember 后能 take 回来,且 take 即清除(不会重复恢复)', async () => {
    const m = await loadModule();
    m.rememberRecoverableHandoff('s1', 'message', '写个登录页');

    expect(m.takeRecoverableHandoff('s1', 'message')).toBe('写个登录页');
    expect(m.takeRecoverableHandoff('s1', 'message')).toBeNull();
  });

  it('keeps the built-in identity in pending and recovery payloads', async () => {
    vi.useFakeTimers();
    const m = await loadModule();
    const text = '/cindy-plugin-creator Make a plugin';
    const intent = { name: 'cindy-plugin-creator', commandName: 'cindy-plugin-creator' };
    m.setPending('creator', { text, builtInSkillIntent: intent });
    expect(m.consumePending('creator')?.builtInSkillIntent).toEqual(intent);
    m.rememberRecoverableHandoff('creator', 'message', text, intent);
    expect(m.takeRecoverableHandoffPayload('creator', 'message')).toMatchObject({ text, builtInSkillIntent: intent });
    expect(m.takeRecoverableHandoffPayload('creator', 'message')).toBeNull();
  });

  it('kind 不匹配时不取走 —— 首条消息与目标各自恢复各自的', async () => {
    const m = await loadModule();
    m.rememberRecoverableHandoff('s1', 'goal', '把测试补全');

    expect(m.takeRecoverableHandoff('s1', 'message')).toBeNull();
    expect(m.takeRecoverableHandoff('s1', 'goal')).toBe('把测试补全');
  });

  it('交付成功才丢副本,且只影响目标会话', async () => {
    const m = await loadModule();
    m.rememberRecoverableHandoff('s1', 'message', 'a');
    m.rememberRecoverableHandoff('s2', 'message', 'b');

    await expect(m.deliverRecoverableHandoff('s1', () => true)).resolves.toBe(true);
    await expect(m.deliverRecoverableHandoff('s1', () => true)).resolves.toBe(true);

    expect(m.takeRecoverableHandoff('s1', 'message')).toBeNull();
    expect(m.takeRecoverableHandoff('s2', 'message')).toBe('b');
  });

  it('空正文不落盘 —— 免得回填出一个空输入框还弹个提示', async () => {
    const m = await loadModule();
    m.rememberRecoverableHandoff('s1', 'message', '');

    expect(m.takeRecoverableHandoff('s1', 'message')).toBeNull();
    expect(memStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it('全部取走后不留空对象残留在 localStorage', async () => {
    const m = await loadModule();
    m.rememberRecoverableHandoff('s1', 'message', 'a');
    m.takeRecoverableHandoff('s1', 'message');

    expect(memStorage.getItem(STORAGE_KEY)).toBeNull();
  });
});

describe('交付语义:只有确认交付成功才丢副本', () => {
  it('deliver resolve false(设备离线 / 访问被撤销 / 远端 enqueue 拒绝)→ 保留副本', async () => {
    const m = await loadModule();
    m.rememberRecoverableHandoff('s1', 'message', '没发出去的话');

    await expect(m.deliverRecoverableHandoff('s1', () => false)).resolves.toBe(false);

    expect(m.takeRecoverableHandoff('s1', 'message')).toBe('没发出去的话');
  });

  it('deliver 抛错 → 保留副本,且错误照常向上冒泡', async () => {
    const m = await loadModule();
    m.rememberRecoverableHandoff('s1', 'goal', '没起成的目标');

    await expect(
      m.deliverRecoverableHandoff('s1', async () => {
        throw new Error('[DEVICE_LINK_NOT_CONNECTED] link down');
      }),
    ).rejects.toThrow('DEVICE_LINK_NOT_CONNECTED');

    expect(m.takeRecoverableHandoff('s1', 'goal')).toBe('没起成的目标');
  });

  it('deliver resolve true → 丢副本', async () => {
    const m = await loadModule();
    m.rememberRecoverableHandoff('s1', 'message', '发出去了');

    await expect(m.deliverRecoverableHandoff('s1', async () => true)).resolves.toBe(true);

    expect(m.takeRecoverableHandoff('s1', 'message')).toBeNull();
  });

  it('clears only the sending account’s copy if the account changes before acceptance', async () => {
    const m = await loadModule();
    const receipt = Promise.withResolvers<boolean>();
    m.setPendingHandoffOwner('first-owner');
    m.rememberRecoverableHandoff('same-session', 'message', 'First account draft');
    const delivery = m.deliverRecoverableHandoff('same-session', () => receipt.promise);

    m.setPendingHandoffOwner('next-owner');
    m.rememberRecoverableHandoff('same-session', 'message', 'Next account draft');
    receipt.resolve(true);
    await delivery;

    expect(m.takeRecoverableHandoff('same-session', 'message')).toBe('Next account draft');
    m.setPendingHandoffOwner('first-owner');
    expect(m.takeRecoverableHandoff('same-session', 'message')).toBeNull();
  });
});

describe('跨重启与命名空间', () => {
  it('副本活在 localStorage 里 —— 重置模块(模拟重启)后仍读得到', async () => {
    const m = await loadModule();
    m.rememberRecoverableHandoff('s1', 'message', '重启前没发出去的话');

    // reset-modules: 模拟渲染进程重启；仅清模块内存，保留 localStorage 副本。
    vi.resetModules();
    const fresh = await import('@/state/pendingFirstMessage');

    expect(fresh.takeRecoverableHandoff('s1', 'message')).toBe('重启前没发出去的话');
  });

  it('按数据归属人分命名空间 —— 换账号读不到上一个账号的正文', async () => {
    const m = await loadModule();
    m.setPendingHandoffOwner('owner-a');
    m.rememberRecoverableHandoff('s1', 'message', 'A 的内容');

    m.setPendingHandoffOwner('owner-b');
    expect(m.takeRecoverableHandoff('s1', 'message')).toBeNull();

    m.setPendingHandoffOwner('owner-a');
    expect(m.takeRecoverableHandoff('s1', 'message')).toBe('A 的内容');
  });

  it('超过 TTL 的残留在下次读取时被丢弃(导航失败的孤儿不无限堆积)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const m = await loadModule();
    m.rememberRecoverableHandoff('s1', 'message', '很久以前');

    vi.setSystemTime(new Date('2026-01-09T00:00:00Z'));
    expect(m.takeRecoverableHandoff('s1', 'message')).toBeNull();
  });

  it('过期项必须真的从磁盘上消失,而不只是读的时候过滤掉', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const m = await loadModule();
    m.rememberRecoverableHandoff('s1', 'message', '敏感的半句话');
    expect(memStorage.getItem(STORAGE_KEY)).toContain('敏感的半句话');

    vi.setSystemTime(new Date('2026-01-09T00:00:00Z'));
    m.takeRecoverableHandoff('other-session', 'message');

    expect(memStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it('过期项被清掉时不牵连同表里仍在有效期内的条目', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const m = await loadModule();
    m.rememberRecoverableHandoff('old', 'message', '旧的');

    vi.setSystemTime(new Date('2026-01-09T00:00:00Z'));
    m.rememberRecoverableHandoff('fresh', 'message', '新的');

    const raw = memStorage.getItem(STORAGE_KEY) ?? '';
    expect(raw).not.toContain('旧的');
    expect(raw).toContain('新的');
    expect(m.takeRecoverableHandoff('fresh', 'message')).toBe('新的');
  });

  it('损坏的整份 JSON 会被覆盖掉,不留在磁盘上', async () => {
    const m = await loadModule();
    memStorage.setItem(STORAGE_KEY, '{ not json');

    expect(m.takeRecoverableHandoff('s1', 'message')).toBeNull();
    expect(memStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it('TTL 之内的正常恢复', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const m = await loadModule();
    m.rememberRecoverableHandoff('s1', 'message', '昨天的');

    vi.setSystemTime(new Date('2026-01-02T00:00:00Z'));
    expect(m.takeRecoverableHandoff('s1', 'message')).toBe('昨天的');
  });
});

describe('降级:副本是尽力而为,不能反过来弄坏发送', () => {
  it('localStorage 写失败(配额满 / 私密窗口)不抛错', async () => {
    const m = await loadModule();
    const spy = vi.spyOn(memStorage, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });

    expect(() => m.rememberRecoverableHandoff('s1', 'message', 'x')).not.toThrow();

    spy.mockRestore();
  });

  it('localStorage 读失败不抛错,按"没有副本"处理', async () => {
    const m = await loadModule();
    const spy = vi.spyOn(memStorage, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError');
    });

    expect(m.takeRecoverableHandoff('s1', 'message')).toBeNull();

    spy.mockRestore();
  });

  it('schema 损坏(手改 / 老版本)静默回退,不炸也不返回垃圾', async () => {
    const m = await loadModule();

    memStorage.setItem(STORAGE_KEY, '{ not json');
    expect(m.takeRecoverableHandoff('s1', 'message')).toBeNull();

    memStorage.setItem(STORAGE_KEY, JSON.stringify(['not', 'an', 'object']));
    expect(m.takeRecoverableHandoff('s1', 'message')).toBeNull();

    memStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        bad: { kind: 'message', text: 42, createdAt: Date.now() },
        good: { kind: 'message', text: 'ok', createdAt: Date.now() },
      }),
    );
    expect(m.takeRecoverableHandoff('bad', 'message')).toBeNull();
    expect(m.takeRecoverableHandoff('good', 'message')).toBe('ok');
  });
});

describe('setPending 60s 到期回调边界', () => {
  it('60 秒未消费时触发一次 onExpire 且立即失效，消费接口随后返回 null', async () => {
    vi.useFakeTimers();
    const m = await loadModule();
    const onExpire = vi.fn();
    m.setPending('s-exp', { text: '/cmd test', onExpire });

    vi.advanceTimersByTime(59_999);
    expect(onExpire).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onExpire).toHaveBeenCalledTimes(1);
    expect(m.consumePending('s-exp')).toBeNull();
  });

  it('60 秒内已消费时取消定时器，不再触发 onExpire', async () => {
    vi.useFakeTimers();
    const m = await loadModule();
    const onExpire = vi.fn();
    m.setPending('s-consumed', { text: '/issue check', onExpire });

    vi.advanceTimersByTime(30_000);
    expect(m.consumePending('s-consumed')?.text).toBe('/issue check');

    vi.advanceTimersByTime(60_000);
    expect(onExpire).not.toHaveBeenCalled();
  });

  it('被新条目替换后旧回调不得执行', async () => {
    vi.useFakeTimers();
    const m = await loadModule();
    const oldExpire = vi.fn();
    const newExpire = vi.fn();
    m.setPending('s-replace', { text: '/cmd old', onExpire: oldExpire });
    vi.advanceTimersByTime(30_000);
    m.setPending('s-replace', { text: '/cmd new', onExpire: newExpire });

    vi.advanceTimersByTime(30_000);
    expect(oldExpire).not.toHaveBeenCalled();
    expect(newExpire).not.toHaveBeenCalled();

    vi.advanceTimersByTime(30_000);
    expect(oldExpire).not.toHaveBeenCalled();
    expect(newExpire).toHaveBeenCalledTimes(1);
  });

  it('切换账号后清掉旧账号的待处理条目与到期回调', async () => {
    vi.useFakeTimers();
    const m = await loadModule();
    const onExpire = vi.fn();
    m.setPendingHandoffOwner('owner-a');
    m.setPending('s-owner', { text: '/goal plan', onExpire });

    m.setPendingHandoffOwner('owner-b');
    vi.advanceTimersByTime(60_000);
    expect(onExpire).not.toHaveBeenCalled();
    expect(m.consumePending('s-owner')).toBeNull();
  });

  it('未传 onExpire 的待发首条消息与目标不会在 60 秒后过期，仅在消费或换账号时清空', async () => {
    vi.useFakeTimers();
    const m = await loadModule();
    const attachment = {
      id: 'att-1',
      name: 'design.png',
      path: '/fixture/design.png',
      ext: 'png',
      size: 3,
      category: 'image' as const,
      mimeType: 'image/png',
      base64: 'AAAA',
    };
    m.setPendingHandoffOwner('owner-a');
    m.setPending('s-remote-slash', { text: '/fixture-skill 按图改', files: [attachment] });
    m.setPendingGoal('s-remote-goal', {
      objective: 'finish release',
      limits: { maxTurns: 10, budgetTokens: null, noProgressLimit: null },
    });

    vi.advanceTimersByTime(120_000);
    expect(m.hasPending('s-remote-slash')).toBe(true);
    expect(m.consumePending('s-remote-slash')).toMatchObject({
      text: '/fixture-skill 按图改',
      files: [attachment],
    });
    expect(m.consumePendingGoal('s-remote-goal')).toMatchObject({
      objective: 'finish release',
    });

    m.setPending('s-owner-msg', { text: '/fixture-skill 按图改', files: [attachment] });
    m.setPendingGoal('s-owner-goal', {
      objective: 'finish release',
      limits: { maxTurns: null, budgetTokens: null, noProgressLimit: null },
    });
    m.setPendingHandoffOwner('owner-b');
    expect(m.hasPending('s-owner-msg')).toBe(false);
    expect(m.consumePending('s-owner-msg')).toBeNull();
    expect(m.consumePendingGoal('s-owner-goal')).toBeNull();
  });

  it('带 onExpire 的条目被不带 onExpire 的新条目替换后不再按 60 秒删除', async () => {
    vi.useFakeTimers();
    const m = await loadModule();
    const oldExpire = vi.fn();
    m.setPending('s-replace-no-expire', { text: '/cmd old', onExpire: oldExpire });
    vi.advanceTimersByTime(30_000);
    m.setPending('s-replace-no-expire', { text: '/fixture-skill keep' });

    vi.advanceTimersByTime(120_000);
    expect(oldExpire).not.toHaveBeenCalled();
    expect(m.consumePending('s-replace-no-expire')?.text).toBe('/fixture-skill keep');
  });

  it('恢复记录支持保存并取回完整草稿（富文本、附件与浏览器评论）', async () => {
    const m = await loadModule();
    const screenshot = { id: 's1', name: 'shot.png', path: '/rehomed/shot.png', ext: 'png', size: 16, category: 'image' as const, mimeType: 'image/png' };
    const draft = {
      text: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '/issue fix' }] }] },
      attachments: [{ id: 'a1', name: 'log.txt', path: '/rehomed/log.txt', ext: 'txt', size: 10, category: 'text' as const, mimeType: 'text/plain' }],
      browserComments: [{
        id: 'c1',
        markerNumber: 1,
        pageUrl: 'https://example.test',
        target: {
          kind: 'text' as const,
          point: { x: 10, y: 20 },
          viewport: { width: 800, height: 600 },
          region: null,
          selectedText: 'q',
          immediate: false,
          targetTag: null,
          targetLabel: null,
          targetRole: null,
          targetSelector: null,
          targetPath: null,
          nearbyText: null,
          themeVariant: null,
          designBaseline: null,
          markerNumber: 1,
        },
        comment: 'note',
        screenshot,
      }],
    };
    m.rememberRecoverableHandoff('s-rich', 'message', '/issue fix', undefined, draft);

    const payload = m.takeRecoverableHandoffPayload('s-rich', 'message');
    expect(payload).toMatchObject({ kind: 'message', text: '/issue fix', draft });
    expect(m.takeRecoverableHandoffPayload('s-rich', 'message')).toBeNull();
  });
});
