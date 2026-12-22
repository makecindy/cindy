// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_DRAFT_SESSION_TITLE } from '@cindy/maker-shared/session-title';

import type { Session } from '@/lib/ccAgent.types';

const list = vi.fn();
vi.mock('@/lib/sessionService', () => ({
  list: (...args: unknown[]) => list(...args),
}));

import { emitAutoTitlePreview, emitAutoTitlePreviewCleared } from '@/lib/sessionsBus';
import { sessionsStore } from '@/lib/sessionsStore';

const SESSION_ID = 's-preview';

function session(over: Partial<Session> = {}): Session {
  return {
    id: SESSION_ID,
    title: DEFAULT_DRAFT_SESSION_TITLE,
    agentKind: 'cc',
    status: 'active',
    workingDir: null,
    createdAt: '2026-07-30T00:00:00.000Z',
    updatedAt: '2026-07-30T00:00:00.000Z',
    ...over,
  } as Session;
}

async function seed(row: Session): Promise<void> {
  list.mockResolvedValue([row]);
  await sessionsStore.ensureByFilter('active');
}

function currentTitle(): string | undefined {
  return sessionsStore.findById(SESSION_ID)?.title;
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionsStore.reset();
});

describe('sessionsStore — 自动起名的即时标题预览', () => {
  it('标题仍是哨兵 → 乐观写入', async () => {
    await seed(session());

    emitAutoTitlePreview(SESSION_ID, '帮我排查登录失败');

    expect(currentTitle()).toBe('帮我排查登录失败');
  });

  it('用户已手动改过名 → 不动,否则会把他的标题在 UI 上顶掉', async () => {
    await seed(session({ title: '我自己起的名字' }));

    emitAutoTitlePreview(SESSION_ID, '这条消息不该改标题');

    expect(currentTitle()).toBe('我自己起的名字');
  });

  it('fork 占位 → 不动(能否覆写由 main 的归属表裁决)', async () => {
    await seed(session({ title: '[Fork] 源会话标题' }));

    emitAutoTitlePreview(SESSION_ID, '第一句话');

    expect(currentTitle()).toBe('[Fork] 源会话标题');
  });

  it('纯附件写下的合成占位 → 不动,等用户真正打字后由 main 换掉', async () => {
    await seed(session({ title: '设计稿-v3.png' }));

    emitAutoTitlePreview(SESSION_ID, '这个报错怎么修');

    expect(currentTitle()).toBe('设计稿-v3.png');
  });

  it('缓存里没有这一行 → 不写入,交给权威广播回填', () => {
    emitAutoTitlePreview(SESSION_ID, '帮我排查登录失败');

    expect(sessionsStore.findById(SESSION_ID)).toBeNull();
  });

  it('预览先于 prependCreated 登记 → 插入第一帧就是用户原文', async () => {
    list.mockResolvedValue([]);
    await sessionsStore.ensureByFilter('active');
    emitAutoTitlePreview(SESSION_ID, '帮我排查登录失败');
    sessionsStore.prependCreated(session());
    expect(currentTitle()).toBe('帮我排查登录失败');
  });

  it('空标题不触发预览(emit 侧已挡掉)', async () => {
    await seed(session());

    emitAutoTitlePreview(SESSION_ID, '');

    expect(currentTitle()).toBe(DEFAULT_DRAFT_SESSION_TITLE);
  });
});

describe('sessionsStore — 预览必须活过全量刷新', () => {
  it('新建会话触发的 forceRefreshAll 不会把预览冲回哨兵', async () => {
    await seed(session());
    emitAutoTitlePreview(SESSION_ID, '帮我排查登录失败');
    expect(currentTitle()).toBe('帮我排查登录失败');

    list.mockResolvedValue([session()]);
    await sessionsStore.forceRefreshAll();

    expect(currentTitle()).toBe('帮我排查登录失败');
  });

  it('桶未加载时先登记,首次 fetch 也能叠加上', async () => {
    emitAutoTitlePreview(SESSION_ID, '第一句话');

    await seed(session());

    expect(currentTitle()).toBe('第一句话');
  });

  it('权威标题落地后预览让位并回收,不再顶着真实标题', async () => {
    await seed(session());
    emitAutoTitlePreview(SESSION_ID, '占位标题');

    sessionsStore.patchLocal(SESSION_ID, { title: '登录失败排查' });
    expect(currentTitle()).toBe('登录失败排查');

    list.mockResolvedValue([session({ title: '登录失败排查' })]);
    await sessionsStore.forceRefreshAll();

    expect(currentTitle()).toBe('登录失败排查');
  });

  it('起名失败 → 撤回预览,标题退回哨兵(不再永久顶着库里不存在的标题)', async () => {
    await seed(session());
    emitAutoTitlePreview(SESSION_ID, '帮我排查登录失败');
    expect(currentTitle()).toBe('帮我排查登录失败');

    emitAutoTitlePreviewCleared(SESSION_ID);

    expect(currentTitle()).toBe(DEFAULT_DRAFT_SESSION_TITLE);
  });

  it('撤回后连叠加层一起回收:后续全量刷新不会把预览翻出来', async () => {
    await seed(session());
    emitAutoTitlePreview(SESSION_ID, '帮我排查登录失败');
    emitAutoTitlePreviewCleared(SESSION_ID);

    list.mockResolvedValue([session()]);
    await sessionsStore.forceRefreshAll();

    expect(currentTitle()).toBe(DEFAULT_DRAFT_SESSION_TITLE);
  });

  it('迟到的撤回不许冲掉已经回流的权威标题', async () => {
    await seed(session());
    emitAutoTitlePreview(SESSION_ID, '帮我排查登录失败');
    sessionsStore.patchLocal(SESSION_ID, { title: '登录失败排查' });

    emitAutoTitlePreviewCleared(SESSION_ID);

    expect(currentTitle()).toBe('登录失败排查');
  });

  it('权威标题与预览逐字相同后再撤回 → 不许把已落库的标题打回哨兵', async () => {
    await seed(session());
    emitAutoTitlePreview(SESSION_ID, '帮我排查登录失败');

    sessionsStore.patchLocal(SESSION_ID, { title: '帮我排查登录失败' });

    emitAutoTitlePreviewCleared(SESSION_ID);

    expect(currentTitle()).toBe('帮我排查登录失败');

    list.mockResolvedValue([session({ title: '帮我排查登录失败' })]);
    await sessionsStore.forceRefreshAll();
    expect(currentTitle()).toBe('帮我排查登录失败');
  });

  it('没有登记过预览时撤回是 no-op(不把用户手动改的名打回哨兵)', async () => {
    await seed(session({ title: '我自己起的名字' }));

    emitAutoTitlePreviewCleared(SESSION_ID);

    expect(currentTitle()).toBe('我自己起的名字');
  });

  it('权威标题晚于在飞的 list 请求写入 → 旧快照不许把它冲回哨兵', async () => {
    await seed(session());

    let releaseStale: (rows: Session[]) => void = () => {};
    list.mockImplementationOnce(() => new Promise<Session[]>((resolve) => {
      releaseStale = resolve;
    }));
    const staleRefresh = sessionsStore.forceRefreshAll();

    expect(sessionsStore.findById(SESSION_ID)).toBeNull();
    sessionsStore.patchLocal(SESSION_ID, { title: '帮我排查登录失败' });

    releaseStale([session()]);
    await staleRefresh;

    expect(currentTitle()).toBe('帮我排查登录失败');
  });

  it('新请求发起于标题写入之后 → override 不再插手,DB 值说了算', async () => {
    await seed(session());
    sessionsStore.patchLocal(SESSION_ID, { title: '帮我排查登录失败' });

    list.mockResolvedValue([session({ title: '别处改的新名字' })]);
    await sessionsStore.forceRefreshAll();

    expect(currentTitle()).toBe('别处改的新名字');
  });

  it('乐观值不许经 override 层洗成「权威标题」把叠加层误回收', async () => {
    list.mockResolvedValue([session()]);
    await sessionsStore.ensureByFilter('active');
    await sessionsStore.ensureByFilter('all');

    let releaseStale: (rows: Session[]) => void = () => {};
    list.mockImplementationOnce(() => new Promise<Session[]>((resolve) => {
      releaseStale = resolve;
    }));
    const staleRefresh = sessionsStore.forceRefresh('active');

    emitAutoTitlePreview(SESSION_ID, '帮我排查登录失败');
    expect(currentTitle()).toBe('帮我排查登录失败');

    releaseStale([session()]);
    await staleRefresh;
    expect(currentTitle()).toBe('帮我排查登录失败');

    list.mockResolvedValue([session()]);
    await sessionsStore.forceRefreshAll();
    expect(currentTitle()).toBe('帮我排查登录失败');
  });

  it('用户手动把标题改成字面量哨兵 → 也算权威写入,预览必须让位', async () => {
    await seed(session());
    emitAutoTitlePreview(SESSION_ID, '帮我排查登录失败');

    sessionsStore.patchLocal(SESSION_ID, { title: DEFAULT_DRAFT_SESSION_TITLE });
    expect(currentTitle()).toBe(DEFAULT_DRAFT_SESSION_TITLE);

    list.mockResolvedValue([session({ title: DEFAULT_DRAFT_SESSION_TITLE })]);
    await sessionsStore.forceRefreshAll();
    expect(currentTitle()).toBe(DEFAULT_DRAFT_SESSION_TITLE);
  });

  it('权威标题恰好等于预览时,后续刷新同样不残留叠加', async () => {
    await seed(session());
    emitAutoTitlePreview(SESSION_ID, '帮我排查登录失败');
    sessionsStore.patchLocal(SESSION_ID, { title: '帮我排查登录失败' });

    list.mockResolvedValue([session({ title: '帮我排查登录失败' })]);
    await sessionsStore.forceRefreshAll();
    list.mockResolvedValue([session({ title: '我自己起的名字' })]);
    await sessionsStore.forceRefreshAll();

    expect(currentTitle()).toBe('我自己起的名字');
  });
});

describe('sessionsStore.getTitleById', () => {
  it('indexes titles across buckets and refreshes after any bucket write', async () => {
    await seed(session({ title: 'Release checklist' }));
    expect(sessionsStore.getTitleById(SESSION_ID)).toBe('Release checklist');
    expect(sessionsStore.getTitleById('missing')).toBeNull();

    list.mockResolvedValue([session({ title: 'Renamed' })]);
    await sessionsStore.forceRefresh('active');
    expect(sessionsStore.getTitleById(SESSION_ID)).toBe('Renamed');
  });

  it('reflects in-place title patches such as the auto-title preview', async () => {
    await seed(session());
    expect(sessionsStore.getTitleById(SESSION_ID)).toBe(DEFAULT_DRAFT_SESSION_TITLE);
    emitAutoTitlePreview(SESSION_ID, '帮我排查登录失败');
    expect(sessionsStore.getTitleById(SESSION_ID)).toBe('帮我排查登录失败');
  });
});
