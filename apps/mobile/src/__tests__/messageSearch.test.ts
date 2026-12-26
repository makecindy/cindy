import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as sharedMessageSearch from '@cindy/maker-shared/message-search';
import {
  buildMobileMessageRenderItems,
  type MobileMessageRenderItem,
  type MobileSubagentGroupItem,
} from '@/session/messageRenderModel';
import {
  findMobileMessageSearchHits,
  nextMessageSearchIndex,
  normalizeMessageSearchIndex,
} from '@/session/messageSearch';
import type { RemoteMessage } from '@/session/types';

vi.mock('@cindy/maker-shared/message-search', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cindy/maker-shared/message-search')>();
  return {
    ...actual,
    findMessageSearchHits: vi.fn(actual.findMessageSearchHits),
  };
});

function message(
  patch: Partial<RemoteMessage> & Pick<RemoteMessage, 'id' | 'role' | 'content'>,
): RemoteMessage {
  return {
    clientId: patch.id,
    sessionId: 's1',
    toolUseId: null,
    agentMeta: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  };
}

function at(seconds: number): string {
  return `2026-01-01T00:00:${String(seconds).padStart(2, '0')}.000Z`;
}

function toolUse(id: string, toolName: string, input: unknown, seconds: number): RemoteMessage {
  return message({
    id,
    role: 'tool_use',
    toolUseId: id,
    content: { toolUseId: id, toolName, input },
    createdAt: at(seconds),
  });
}

describe('messageSearch', () => {
  it('finds message body and attachment path matches in rendered items', () => {
    const items = buildMobileMessageRenderItems([
      message({
        id: 'user',
        role: 'user',
        content: {
          text: 'Please inspect the release notes.',
          files: [{ name: 'roadmap.pdf', path: '/repo/docs/roadmap.pdf' }],
        },
        createdAt: at(1),
      }),
      message({ id: 'answer', role: 'assistant', content: 'The notes look consistent.', createdAt: at(2) }),
    ]);

    expect(findMobileMessageSearchHits(items, 'release notes')).toMatchObject([
      { itemKey: 'message-user', sourceKey: 'user', label: 'user' },
    ]);
    expect(findMobileMessageSearchHits(items, 'roadmap.pdf')).toMatchObject([
      { itemKey: 'message-user', sourceKey: 'user', label: 'user' },
    ]);
  });

  it('matches visible attachment metadata without searching inline image bytes', () => {
    const items = buildMobileMessageRenderItems([
      message({
        id: 'photo', role: 'user', createdAt: at(1),
        content: { text: '请核对结果', images: [{ name: '会议截图.png', mimeType: 'image/png', base64: 'QUJDREVGR0g=' }] },
      }),
      message({
        id: 'reference', role: 'user', createdAt: at(2),
        content: { text: 'literal data: in the message', images: [{ name: 'reference.png', url: 'https://example.test/sample-name.png' }] },
      }),
    ]);

    expect(findMobileMessageSearchHits(items, 'revgr0g')).toEqual([]);
    expect(findMobileMessageSearchHits(items, 'data:').map(hit => hit.sourceKey)).toEqual(['reference']);
    expect(findMobileMessageSearchHits(items, 'sample-name.png').map(hit => hit.sourceKey)).toEqual(['reference']);
    expect(findMobileMessageSearchHits(items, 'image/png').map(hit => hit.sourceKey)).toEqual(['photo', 'reference']);
    const hit = findMobileMessageSearchHits(items, '会议截图')[0];
    expect(hit?.sourceKey).toBe('photo');
    expect(hit?.preview).not.toContain('QUJDREVGR0g');
  });

  it('returns the parent work group key when a folded child matches', () => {
    const items = buildMobileMessageRenderItems([
      message({ id: 'user', role: 'user', content: 'run tests', createdAt: at(1) }),
      message({
        id: 'thinking',
        role: 'thinking',
        content: { text: 'checking commands', durationMs: 1200, isRedacted: false },
        createdAt: at(2),
      }),
      toolUse('bash-1', 'Bash', { command: 'pnpm test:mobile' }, 3),
      message({
        id: 'answer',
        role: 'assistant',
        content: 'Mobile test passed.',
        createdAt: at(8),
      }),
    ]);

    const hits = findMobileMessageSearchHits(items, 'test:mobile');
    expect(hits).toMatchObject([
      {
        itemKey: 'work-thinking',
        sourceKey: 'bash-1',
        label: 'Bash',
      },
    ]);
    expect(hits[0]?.preview).toContain('pnpm test:mobile');
  });

  it('searches todo and diff payload text without expanding UI components first', () => {
    const items = buildMobileMessageRenderItems([
      toolUse('todo-1', 'TodoWrite', {
        todos: [{ content: 'Verify remote screenshots', status: 'in_progress' }],
      }, 1),
      toolUse('edit-1', 'Edit', {
        file_path: '/repo/apps/mobile/app/sessions/[sessionId].tsx',
        old_string: 'placeholder',
        new_string: 'message search panel',
      }, 2),
      message({ id: 'answer', role: 'assistant', content: 'done', createdAt: at(5) }),
    ]);

    expect(findMobileMessageSearchHits(items, 'remote screenshots')[0]).toMatchObject({
      itemKey: 'todo-todo-1',
      sourceKey: 'todo-todo-1',
      label: 'todo',
    });
    expect(findMobileMessageSearchHits(items, 'message search panel')[0]).toMatchObject({
      itemKey: 'work-edit-1',
      sourceKey: 'edit-1',
      label: 'Edit',
    });
  });

  it('normalizes and wraps active hit indexes', () => {
    expect(normalizeMessageSearchIndex(0, 5)).toBe(-1);
    expect(normalizeMessageSearchIndex(3, -1)).toBe(0);
    expect(normalizeMessageSearchIndex(3, 7)).toBe(2);
    expect(nextMessageSearchIndex(3, -1, 'next')).toBe(0);
    expect(nextMessageSearchIndex(3, -1, 'previous')).toBe(2);
    expect(nextMessageSearchIndex(3, 2, 'next')).toBe(0);
    expect(nextMessageSearchIndex(3, 0, 'previous')).toBe(2);
  });
});

describe('messageSearch — 子 agent 卡内可见文本可被搜索(回归)', () => {
  function firstSubagentGroup(items: readonly MobileMessageRenderItem[]): MobileSubagentGroupItem {
    const group = items.find((item): item is MobileSubagentGroupItem => item.type === 'subagent_group');
    if (!group) throw new Error('expected a subagent_group in render items');
    return group;
  }

  function buildItemsWithSubagent(): MobileMessageRenderItem[] {
    return buildMobileMessageRenderItems([
      message({ id: 'user', role: 'user', content: 'TOPLEVELTOKEN', createdAt: at(1) }),
      toolUse('A1', 'Agent', { description: '调研 DESCTOKEN', subagent_type: 'Explore' }, 2),
      message({
        id: 'child',
        role: 'assistant',
        content: '子 agent 内层输出 CHILDTOKEN',
        agentMeta: { parentUuid: 'A1' },
        createdAt: at(3),
      }),
      message({ id: 'A1r', role: 'tool_result', toolUseId: 'A1', content: '子 agent 终稿 SUMMARYTOKEN', createdAt: at(4) }),
    ]);
  }

  it('命中顶层普通消息(回归:不被子 agent 改动破坏)', () => {
    const hits = findMobileMessageSearchHits(buildItemsWithSubagent(), 'TOPLEVELTOKEN');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.preview).toContain('TOPLEVELTOKEN');
  });

  it('命中子 agent 内层 childItems,itemKey 映射到父卡片', () => {
    const items = buildItemsWithSubagent();
    const group = firstSubagentGroup(items);
    const hits = findMobileMessageSearchHits(items, 'CHILDTOKEN');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.itemKey).toBe(group.key);
    expect(hits[0]?.preview).toContain('CHILDTOKEN');
  });

  it('命中子 agent 终稿 summary,itemKey 映射到父卡片', () => {
    const items = buildItemsWithSubagent();
    const group = firstSubagentGroup(items);
    expect(group.summary).toContain('SUMMARYTOKEN');
    const hits = findMobileMessageSearchHits(items, 'SUMMARYTOKEN');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.itemKey).toBe(group.key);
  });

  it('命中子 agent 卡头派活描述,itemKey 映射到父卡片', () => {
    const items = buildItemsWithSubagent();
    const group = firstSubagentGroup(items);
    const hits = findMobileMessageSearchHits(items, 'DESCTOKEN');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.itemKey).toBe(group.key);
  });

  it('每个 subagent_group 至多产一个 hit', () => {
    const items = buildItemsWithSubagent();
    const group = firstSubagentGroup(items);
    const hits = findMobileMessageSearchHits(items, '子 agent');
    expect(hits.filter((hit) => hit.itemKey === group.key)).toHaveLength(1);
  });

  it('嵌套卡片首个命中后跳过剩余子树，继续搜索下一条顶层消息', () => {
    const inner = firstSubagentGroup(buildItemsWithSubagent());
    let laterReads = 0;
    const later = {
      ...inner,
      key: 'later',
      get childItems() {
        laterReads += 1;
        return inner.childItems;
      },
    };
    const outer = { ...inner, key: 'outer', childItems: [inner, later] };
    const next = buildMobileMessageRenderItems([
      message({ id: 'next', role: 'assistant', content: 'Another CHILDTOKEN' }),
    ]);
    expect(findMobileMessageSearchHits([outer, ...next], 'CHILDTOKEN')).toMatchObject([
      { itemKey: 'outer', sourceKey: 'child' },
      { itemKey: 'message-next', sourceKey: 'next' },
    ]);
    expect(laterReads).toBe(0);
  });

  it('无匹配返回空', () => {
    expect(findMobileMessageSearchHits(buildItemsWithSubagent(), 'NOSUCHTOKEN')).toEqual([]);
  });
});

describe('messageSearch — 可搜索文本缓存', () => {
  function sharedScan(items: readonly MobileMessageRenderItem[], query: string) {
    return sharedMessageSearch.findMessageSearchHits(
      items as unknown as Parameters<typeof sharedMessageSearch.findMessageSearchHits>[0],
      query,
    );
  }

  function cachedScanSubagentItems(): MobileMessageRenderItem[] {
    return buildMobileMessageRenderItems([
      message({ id: 'user', role: 'user', content: 'TOPLEVELTOKEN', createdAt: at(1) }),
      toolUse('A1', 'Agent', { description: '调研 DESCTOKEN', subagent_type: 'Explore' }, 2),
      message({
        id: 'child',
        role: 'assistant',
        content: '子 agent 内层输出 CHILDTOKEN',
        agentMeta: { parentUuid: 'A1' },
        createdAt: at(3),
      }),
      message({ id: 'A1r', role: 'tool_result', toolUseId: 'A1', content: '子 agent 终稿 SUMMARYTOKEN', createdAt: at(4) }),
    ]);
  }

  beforeEach(() => {
    vi.mocked(sharedMessageSearch.findMessageSearchHits).mockClear();
  });

  it('分组条目的可搜索文本只归一化一次，带组合符的字符不被二次重组', () => {
    const items = buildMobileMessageRenderItems([
      toolUse('bash-1', 'Bash', { command: 'echo J\u030C' }, 1),
      message({ id: 'bash-1r', role: 'tool_result', toolUseId: 'bash-1', content: 'done', createdAt: at(2) }),
    ]);
    for (const query of ['J\u030C', 'echo j', 'ECHO J\u030C']) {
      const hits = findMobileMessageSearchHits(items, query);
      expect(hits.length).toBeGreaterThan(0);
      expect(hits).toEqual(sharedScan(items, query));
    }
    for (const query of ['echo k', 'missing-token', 'echo j\u030C done']) {
      expect(findMobileMessageSearchHits(items, query)).toEqual([]);
    }
  });

  it('非匹配查询的重复扫描不再重建每条消息的搜索文本', () => {
    const items = buildMobileMessageRenderItems([
      message({ id: 'user', role: 'user', content: 'Please inspect the release notes.', createdAt: at(1) }),
      message({ id: 'answer', role: 'assistant', content: 'The notes look consistent.', createdAt: at(2) }),
    ]);
    expect(findMobileMessageSearchHits(items, 'consistent')).toEqual(sharedScan(items, 'consistent'));
    vi.mocked(sharedMessageSearch.findMessageSearchHits).mockClear();
    expect(findMobileMessageSearchHits(items, 'absent-token-xyz')).toEqual([]);
    expect(sharedMessageSearch.findMessageSearchHits).not.toHaveBeenCalled();
  });

  it('缓存路径的命中与共享扫描逐项一致', () => {
    const items = buildMobileMessageRenderItems([
      message({
        id: 'user',
        role: 'user',
        content: {
          text: 'Plan the RELEASE notes.',
          files: [{ name: 'roadmap.pdf', path: '/repo/docs/roadmap.pdf' }],
        },
        createdAt: at(1),
      }),
      message({
        id: 'thinking',
        role: 'thinking',
        content: { text: 'checking σ commands', durationMs: 10, isRedacted: false },
        createdAt: at(2),
      }),
      toolUse('bash-1', 'Bash', { command: 'pnpm test:mobile' }, 3),
      toolUse('todo-1', 'TodoWrite', {
        todos: [{ content: 'Verify remote screenshots', status: 'in_progress' }],
      }, 4),
      message({ id: 'answer', role: 'assistant', content: 'The ς word and  notes look consistent.', createdAt: at(8) }),
    ]);
    for (const query of [
      'release notes',
      'RELEASE  NOTES',
      'test:mobile',
      'remote screenshots',
      'σ',
      'ς',
      'checking',
      'missing-token',
      '',
    ]) {
      expect(findMobileMessageSearchHits(items, query)).toEqual(sharedScan(items, query));
    }
    const warm = findMobileMessageSearchHits(items, 'release notes');
    expect(findMobileMessageSearchHits(items, 'release notes')).toEqual(warm);
  });

  it('消息对象被替换后按新内容重建命中', () => {
    const base = buildMobileMessageRenderItems([
      message({ id: 'user', role: 'user', content: 'plan the launch', createdAt: at(1) }),
      message({ id: 'answer', role: 'assistant', content: 'ALPHATOKEN status', createdAt: at(2) }),
    ]);
    expect(findMobileMessageSearchHits(base, 'ALPHATOKEN')).toHaveLength(1);
    const streamed = base.map((item) => item.type === 'message' && item.key === 'message-answer'
      ? { ...item, message: { ...item.message, body: 'BETATOKEN status' } }
      : item);
    expect(findMobileMessageSearchHits(streamed, 'ALPHATOKEN')).toEqual([]);
    expect(findMobileMessageSearchHits(streamed, 'BETATOKEN')).toHaveLength(1);
    expect(findMobileMessageSearchHits(base, 'ALPHATOKEN')).toHaveLength(1);
    expect(findMobileMessageSearchHits(base, 'plan the launch')).toHaveLength(1);
  });

  it('子 agent 组跨查询扫描命中保持一致', () => {
    const items = cachedScanSubagentItems();
    const first = findMobileMessageSearchHits(items, 'SUMMARYTOKEN');
    expect(first).toHaveLength(1);
    expect(findMobileMessageSearchHits(items, 'CHILDTOKEN')).toHaveLength(1);
    expect(findMobileMessageSearchHits(items, 'SUMMARYTOKEN')).toEqual(first);
  });
});
