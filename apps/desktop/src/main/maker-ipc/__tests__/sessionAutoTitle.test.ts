import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getCurrentDbClientSnapshot } from '../../localDb/client/current.js';

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }),
}));

vi.mock('../../localDb/client/current.js', () => {
  const owner = { userId: 'title-test' };
  return { getCurrentDbClientSnapshot: () => owner };
});

vi.mock('../../localDb/ipc/sessions.js', () => ({
  getOverwritableAutoTitle: vi.fn(async () => ({
    title: 'New Maker',
    agentKind: 'claude-code',
    isDefaultDraftTitle: true,
  })),
  isUntitledSessionAwaitingAutoTitle: vi.fn(async () => true),
  persistSessionTitleIfStillDraft: vi.fn(async () => true),
  setOnUserSessionTitleWritten: vi.fn(),
  normalizeAutoTitle: (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 40).trimEnd(),
}));

vi.mock('../title.js', () => ({
  generateMakerSessionTitle: vi.fn(async () => 'mock title'),
}));

import {
  isSessionAutoTitleEligible,
  registerSessionAutoTitleHooks,
  runSessionAutoTitle,
  __resetSessionAutoTitleStateForTest,
  type SessionAutoTitleDeps,
} from '../sessionAutoTitle.js';

beforeEach(() => {
  __resetSessionAutoTitleStateForTest();
  registerSessionAutoTitleHooks({ isUserMessageScreeningActive: () => false });
});

function makeDeps(overrides: Partial<SessionAutoTitleDeps> = {}): SessionAutoTitleDeps {
  return {
    resolveOverwritableTitle: vi.fn(async (_id: string, placeholder?: string) => ({
      title: placeholder ?? 'New Maker',
      agentKind: 'codex' as const,
      isDefaultDraftTitle: placeholder === undefined,
    })),
    generateTitle: vi.fn(async () => '登录失败排查'),
    persistTitle: vi.fn(async () => true),
    ...overrides,
  };
}

function persistCalls(deps: SessionAutoTitleDeps): Array<[string, string | undefined]> {
  return (deps.persistTitle as ReturnType<typeof vi.fn>).mock.calls.map(
    (c) => [c[1], c[2]] as [string, string | undefined],
  );
}

describe('runSessionAutoTitle — 用户写了字', () => {
  it('uses the visible instruction as placeholder while naming from the full separate context', async () => {
    const deps = makeDeps();
    const text = 'Look here\n\nWindow details: login request failed';
    await runSessionAutoTitle({ sessionId: 's1', text, placeholderText: 'Look here', agentKind: 'codex' }, deps);
    expect(persistCalls(deps)[0]).toEqual(['Look here', 'New Maker']);
    expect(deps.generateTitle).toHaveBeenCalledWith(text, 'codex', 's1');
  });
  it('先写原话占位,再用智能标题覆盖占位(期望值 = 占位串)', async () => {
    const deps = makeDeps();

    const result = await runSessionAutoTitle(
      { sessionId: 's1', text: ' 帮我排查登录失败 ', agentKind: 'claude-code' },
      deps,
    );

    expect(result).toEqual({ applied: true, done: true });
    expect(deps.generateTitle).toHaveBeenCalledWith('帮我排查登录失败', 'codex', 's1');
    expect(persistCalls(deps)).toEqual([
      ['帮我排查登录失败', 'New Maker'],
      ['登录失败排查', '帮我排查登录失败'],
    ]);
  });

  it('占位先落库 —— 智能标题尚未返回时侧边栏已不是 New Maker', async () => {
    const order: string[] = [];
    const deps = makeDeps({
      persistTitle: vi.fn(async (_id: string, title: string) => {
        order.push(`persist:${title}`);
        return true;
      }),
      generateTitle: vi.fn(async () => {
        order.push('generate');
        return '登录失败排查';
      }),
    });

    await runSessionAutoTitle({ sessionId: 's1', text: '帮我排查登录失败', agentKind: 'codex' }, deps);

    expect(order).toEqual(['persist:帮我排查登录失败', 'generate', 'persist:登录失败排查']);
  });

  it('智能标题生成失败时保留占位(不再停在 New Maker)', async () => {
    const deps = makeDeps({ generateTitle: vi.fn(async () => null) });

    const result = await runSessionAutoTitle(
      { sessionId: 's1', text: '帮我看下报错', agentKind: 'codex' },
      deps,
    );

    expect(result).toEqual({ applied: true, done: true });
    expect(persistCalls(deps)).toEqual([['帮我看下报错', 'New Maker']]);
  });

  it('超长首句占位按 40 字截断,覆盖时期望值用截断后的串', async () => {
    const deps = makeDeps();

    await runSessionAutoTitle(
      { sessionId: 's1', text: '排'.repeat(60), agentKind: 'claude-code' },
      deps,
    );

    expect(persistCalls(deps)).toEqual([
      ['排'.repeat(40), 'New Maker'],
      ['登录失败排查', '排'.repeat(40)],
    ]);
  });
});

describe('runSessionAutoTitle — 用户一个字没写(合成描述)', () => {
  it('只写占位,绝不调用标题模型', async () => {
    const deps = makeDeps();

    const result = await runSessionAutoTitle(
      { sessionId: 's1', text: '设计稿-v3.png', agentKind: 'codex', isUserText: false },
      deps,
    );

    expect(deps.generateTitle).not.toHaveBeenCalled();
    expect(persistCalls(deps)).toEqual([['设计稿-v3.png', 'New Maker']]);
    expect(result).toEqual({ applied: true, done: false });
  });

  it('先只贴图、后打字 → 第二条消息把合成占位换成用户写的内容', async () => {
    const deps = makeDeps();

    await runSessionAutoTitle(
      { sessionId: 's1', text: '设计稿-v3.png', agentKind: 'codex', isUserText: false },
      deps,
    );
    await runSessionAutoTitle({ sessionId: 's1', text: '这个报错怎么修', agentKind: 'codex' }, deps);

    expect(persistCalls(deps)).toEqual([
      ['设计稿-v3.png', 'New Maker'],
      ['这个报错怎么修', '设计稿-v3.png'],
      ['登录失败排查', '这个报错怎么修'],
    ]);
  });

  it('合成占位真的没写进去时,下一条消息仍按草稿占位覆写', async () => {
    const deps = makeDeps({
      persistTitle: vi.fn(async () => false),
      resolveOverwritableTitle: vi.fn(async () => ({
        title: 'New Maker',
        agentKind: 'codex' as const,
        isDefaultDraftTitle: true,
      })),
    });

    await runSessionAutoTitle(
      { sessionId: 's1', text: '设计稿-v3.png', agentKind: 'codex', isUserText: false },
      deps,
    );
    await runSessionAutoTitle({ sessionId: 's1', text: '这个报错怎么修', agentKind: 'codex' }, deps);

    expect(persistCalls(deps)).toEqual([
      ['设计稿-v3.png', 'New Maker'],
      ['这个报错怎么修', 'New Maker'],
      ['登录失败排查', 'New Maker'],
    ]);
  });

  it('占位写入回执丢失(UPDATE 已提交但回读失败)后,用户文字仍能替换它', async () => {
    const deps = makeDeps({
      persistTitle: vi
        .fn(async () => true)
        .mockRejectedValueOnce(new Error('db worker restarted')),
    });

    const first = await runSessionAutoTitle(
      { sessionId: 's1', text: '设计稿-v3.png', agentKind: 'codex', isUserText: false },
      deps,
    );
    expect(first).toEqual({ applied: false, done: false });

    await runSessionAutoTitle({ sessionId: 's1', text: '这个报错怎么修', agentKind: 'codex' }, deps);

    expect(persistCalls(deps)).toEqual([
      ['设计稿-v3.png', 'New Maker'],
      ['这个报错怎么修', '设计稿-v3.png'],
      ['登录失败排查', '这个报错怎么修'],
    ]);
  });

  it('用户把标题改成与占位逐字相同的串时,智能标题不得盖掉它', async () => {
    const { setOnUserSessionTitleWritten } = await import('../../localDb/ipc/sessions.js');
    registerSessionAutoTitleHooks();
    const notify = vi.mocked(setOnUserSessionTitleWritten).mock.calls.at(-1)?.[0];
    expect(notify).toBeTypeOf('function');

    const deps = makeDeps({
      generateTitle: vi.fn(async () => {
        notify?.('s1', getCurrentDbClientSnapshot());
        return '登录失败排查';
      }),
    });

    const result = await runSessionAutoTitle(
      { sessionId: 's1', text: '帮我排查登录失败', agentKind: 'codex' },
      deps,
    );

    expect(persistCalls(deps)).toEqual([['帮我排查登录失败', 'New Maker']]);
    expect(result).toEqual({ applied: true, done: true });
  });

  it('装了 will-user-message 拦截意识时,不把用户原话送去标题模型', async () => {
    registerSessionAutoTitleHooks({ isUserMessageScreeningActive: () => true });
    const deps = makeDeps();

    const result = await runSessionAutoTitle(
      { sessionId: 's1', text: '我的身份证号是 xxx', agentKind: 'codex' },
      deps,
    );

    expect(deps.generateTitle).not.toHaveBeenCalled();
    expect(persistCalls(deps)).toEqual([['我的身份证号是 xxx', 'New Maker']]);
    expect(result).toEqual({ applied: true, done: true });
  });

  it('没有拦截意识时照常调标题模型(绝大多数用户走这条)', async () => {
    registerSessionAutoTitleHooks({ isUserMessageScreeningActive: () => false });
    const deps = makeDeps();

    await runSessionAutoTitle({ sessionId: 's1', text: '帮我排查登录失败', agentKind: 'codex' }, deps);

    expect(deps.generateTitle).toHaveBeenCalled();
  });

  it('用户改过名的会话:后续消息一律不再起名', async () => {
    const { setOnUserSessionTitleWritten } = await import('../../localDb/ipc/sessions.js');
    registerSessionAutoTitleHooks();
    vi.mocked(setOnUserSessionTitleWritten).mock.calls.at(-1)?.[0]?.('s1', getCurrentDbClientSnapshot());

    const deps = makeDeps();
    const result = await runSessionAutoTitle(
      { sessionId: 's1', text: '这个报错怎么修', agentKind: 'codex' },
      deps,
    );

    expect(deps.persistTitle).not.toHaveBeenCalled();
    expect(deps.resolveOverwritableTitle).not.toHaveBeenCalled();
    expect(result).toEqual({ applied: false, done: true });
    expect(await isSessionAutoTitleEligible('s1')).toBe(false);
  });

  it('标题已不是系统占位时,预检顺手回收过期归属', async () => {
    const { isUntitledSessionAwaitingAutoTitle } = await import('../../localDb/ipc/sessions.js');
    const eligible = vi.mocked(isUntitledSessionAwaitingAutoTitle);

    await runSessionAutoTitle(
      { sessionId: 's1', text: '设计稿-v3.png', agentKind: 'codex', isUserText: false },
      makeDeps(),
    );
    eligible.mockClear();
    eligible.mockResolvedValueOnce(false);
    await isSessionAutoTitleEligible('s1');

    eligible.mockResolvedValueOnce(true);
    await isSessionAutoTitleEligible('s1');
    expect(eligible).toHaveBeenLastCalledWith('s1', undefined);
  });

  it('已有合成占位时,再来一条纯附件消息不改标题(与本机路径一致)', async () => {
    const deps = makeDeps();

    await runSessionAutoTitle(
      { sessionId: 's1', text: '设计稿-v3.png', agentKind: 'codex', isUserText: false },
      deps,
    );
    const result = await runSessionAutoTitle(
      { sessionId: 's1', text: '截图2.png', agentKind: 'codex', isUserText: false },
      deps,
    );

    expect(result).toEqual({ applied: false, done: false });
    expect(persistCalls(deps)).toEqual([['设计稿-v3.png', 'New Maker']]);
    expect(deps.generateTitle).not.toHaveBeenCalled();
  });

  it('fork 占位不被纯附件输入顶掉(远控与本机行为一致)', async () => {
    const deps = makeDeps({
      resolveOverwritableTitle: vi.fn(async () => ({
        title: '[Fork] 源会话标题',
        agentKind: 'codex' as const,
        isDefaultDraftTitle: false,
      })),
    });

    const result = await runSessionAutoTitle(
      { sessionId: 's1', text: '设计稿-v3.png', agentKind: 'codex', isUserText: false },
      deps,
    );

    expect(result).toEqual({ applied: false, done: false });
    expect(deps.persistTitle).not.toHaveBeenCalled();
  });

  it('用户文字占位写失败时保留归属,后续消息仍认得出 DB 里的合成标题', async () => {
    const persistTitle = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    const deps = makeDeps({ persistTitle });

    await runSessionAutoTitle(
      { sessionId: 's1', text: '设计稿-v3.png', agentKind: 'codex', isUserText: false },
      deps,
    );
    await runSessionAutoTitle({ sessionId: 's1', text: '这个报错怎么修', agentKind: 'codex' }, deps);
    persistTitle.mockClear();
    await runSessionAutoTitle({ sessionId: 's1', text: '再试一次', agentKind: 'codex' }, deps);

    expect(persistCalls(deps)[0]).toEqual(['再试一次', '设计稿-v3.png']);
  });
});

describe('runSessionAutoTitle — 资格与失败语义', () => {
  it('标题已不是系统占位(用户改过名)→ 不写不生成,并标记 done', async () => {
    const deps = makeDeps({ resolveOverwritableTitle: vi.fn(async () => null) });

    const result = await runSessionAutoTitle(
      { sessionId: 's1', text: '继续说', agentKind: 'codex' },
      deps,
    );

    expect(result).toEqual({ applied: false, done: true });
    expect(deps.generateTitle).not.toHaveBeenCalled();
    expect(deps.persistTitle).not.toHaveBeenCalled();
  });

  it('资格检查失败(DB 抖动)不下结论 —— done=false 让下一条消息重试', async () => {
    const deps = makeDeps({
      resolveOverwritableTitle: vi.fn(async () => {
        throw new Error('db busy');
      }),
    });

    const result = await runSessionAutoTitle(
      { sessionId: 's1', text: '帮我排查登录失败', agentKind: 'codex' },
      deps,
    );

    expect(result).toEqual({ applied: false, done: false });
    expect(deps.persistTitle).not.toHaveBeenCalled();
  });

  it('占位写入抛错不阻断智能起名', async () => {
    const deps = makeDeps({
      persistTitle: vi.fn().mockRejectedValueOnce(new Error('db busy')).mockResolvedValueOnce(true),
    });

    const result = await runSessionAutoTitle(
      { sessionId: 's1', text: '帮我排查登录失败', agentKind: 'codex' },
      deps,
    );

    expect(deps.generateTitle).toHaveBeenCalled();
    expect(result).toEqual({ applied: true, done: true });
  });

  it('两段写入全失败 → done=false,不把会话永久钉在占位上', async () => {
    const deps = makeDeps({
      persistTitle: vi.fn(async () => false),
      resolveOverwritableTitle: vi.fn(async () => ({
        title: 'New Maker',
        agentKind: 'codex' as const,
        isDefaultDraftTitle: true,
      })),
    });

    const result = await runSessionAutoTitle(
      { sessionId: 's1', text: '帮我排查登录失败', agentKind: 'codex' },
      deps,
    );

    expect(result).toEqual({ applied: false, done: false });
  });

  it('用户文字占位回执丢失时重读权威标题,智能标题按真实值覆写', async () => {
    const titles = ['New Maker', '帮我排查登录失败'];
    const deps = makeDeps({
      persistTitle: vi.fn(async () => true).mockRejectedValueOnce(new Error('worker restarted')),
      resolveOverwritableTitle: vi.fn(async () => ({
        title: titles.shift() ?? '帮我排查登录失败',
        agentKind: 'codex' as const,
        isDefaultDraftTitle: false,
      })),
    });

    const result = await runSessionAutoTitle(
      { sessionId: 's1', text: '帮我排查登录失败', agentKind: 'codex' },
      deps,
    );

    expect(persistCalls(deps)).toEqual([
      ['帮我排查登录失败', 'New Maker'],
      ['登录失败排查', '帮我排查登录失败'],
    ]);
    expect(result).toEqual({ applied: true, done: true });
  });

  it('回执丢失后重读发现用户已改名 → 不再尝试', async () => {
    const titles: Array<null | { title: string }> = [{ title: 'New Maker' }, null];
    const deps = makeDeps({
      persistTitle: vi.fn(async () => false),
      resolveOverwritableTitle: vi.fn(async () => {
        const next = titles.shift();
        return next ? { ...next, agentKind: 'codex' as const, isDefaultDraftTitle: true } : null;
      }),
    });

    const result = await runSessionAutoTitle(
      { sessionId: 's1', text: '帮我排查登录失败', agentKind: 'codex' },
      deps,
    );

    expect(deps.generateTitle).not.toHaveBeenCalled();
    expect(result).toEqual({ applied: false, done: true });
  });

  it('纯附件输入(无文本)不起名也不写占位', async () => {
    const deps = makeDeps();

    const result = await runSessionAutoTitle(
      { sessionId: 's1', text: '   ', agentKind: 'claude-code' },
      deps,
    );

    expect(result).toEqual({ applied: false, done: false });
    expect(deps.resolveOverwritableTitle).not.toHaveBeenCalled();
    expect(deps.persistTitle).not.toHaveBeenCalled();
  });
});

describe('runSessionAutoTitle — 同会话串行', () => {
  it('并发的附件消息与文字消息不互相覆盖,文字最终胜出', async () => {
    const titles: string[] = ['New Maker'];
    const deps: SessionAutoTitleDeps = {
      resolveOverwritableTitle: vi.fn(async (_id: string, placeholder?: string) => {
        const current = titles[titles.length - 1];
        if (current !== 'New Maker' && current !== placeholder) return null;
        return {
          title: current,
          agentKind: 'codex' as const,
          isDefaultDraftTitle: current === 'New Maker',
        };
      }),
      generateTitle: vi.fn(async () => null),
      persistTitle: vi.fn(async (_id: string, title: string, expected?: string) => {
        const current = titles[titles.length - 1];
        if (current !== (expected ?? 'New Maker')) return false;
        titles.push(title);
        return true;
      }),
    };

    const attachment = runSessionAutoTitle(
      { sessionId: 's1', text: '设计稿-v3.png', agentKind: 'codex', isUserText: false },
      deps,
    );
    const typed = runSessionAutoTitle(
      { sessionId: 's1', text: '这个报错怎么修', agentKind: 'codex' },
      deps,
    );
    await Promise.all([attachment, typed]);

    expect(titles[titles.length - 1]).toBe('这个报错怎么修');
  });
});
