import { describe, expect, it, vi } from 'vitest';

import {
  collectContentHitsUntilUniqueSessions,
  fuzzyTitleMatch,
  mergeConversationSearchResults,
  normalizeConversationContentPreview,
  textPreview,
  visibleMessageText,
  visibleMessageTextForConversationSearch,
} from '../conversationSearch.pure';
import type { ConversationSearchSessionSummary } from '../../../shared/conversationSearch';

function session(
  id: string,
  title: string,
  updatedAt: string,
): ConversationSearchSessionSummary {
  return {
    id,
    title,
    workingDir: null,
    workspaceKind: 'project',
    agentKind: 'cc',
    status: 'active',
    source: 'desktop',
    orcaRole: null,
    parentSessionId: null,
    userSendAt: null,
    updatedAt,
    createdAt: updatedAt,
    _count: { messages: 1 },
  };
}

describe('conversationSearch.pure', () => {
  it('preserves findings and code indentation for result cards while search stays one line', () => {
    const findings = '## Findings\n\n- P1: Discount\n- P2: Shipping\n\n```ts\nif (ready) {\n  ship();\n}\n```';
    for (const content of [findings, JSON.stringify([
      { type: 'thinking', thinking: 'private reasoning' },
      { type: 'text', text: findings },
    ])]) {
      expect(visibleMessageText('assistant', content)).toBe(findings);
      expect(visibleMessageTextForConversationSearch('assistant', content)).toBe(
        findings.replace(/\s+/g, ' '),
      );
    }
  });

  it('scores and highlights fuzzy title matches', () => {
    const match = fuzzyTitleMatch('Chat History', 'ch');
    expect(match).not.toBeNull();
    expect(match?.indices).toEqual([0, 1]);
  });

  it('keeps title matches above content-only matches', () => {
    const titleSession = session('s1', 'Billing Search', '2026-01-01T00:00:00.000Z');
    const contentSession = session('s2', 'Unrelated', '2026-06-01T00:00:00.000Z');
    const results = mergeConversationSearchResults({
      titleMatches: [{ session: titleSession, score: 10, indices: [0] }],
      contentHits: [{
        session: contentSession,
        hit: {
          messageId: 'm2',
          messageClientId: 'c2',
          role: 'assistant',
          createdAt: contentSession.updatedAt,
          snippet: null,
          preview: 'billing search details',
          score: 99,
          ftsRank: null,
          vectorRank: 1,
        },
      }],
      limit: 10,
    });
    expect(results.map((r) => r.session.id)).toEqual(['s1', 's2']);
  });

  it('can sort merged results by newest activity', () => {
    const olderTitleSession = session('s1', 'Billing Search', '2026-01-01T00:00:00.000Z');
    const newerContentSession = session('s2', 'Unrelated', '2026-06-01T00:00:00.000Z');
    const results = mergeConversationSearchResults({
      titleMatches: [{ session: olderTitleSession, score: 10, indices: [0] }],
      contentHits: [{
        session: newerContentSession,
        hit: {
          messageId: 'm2',
          messageClientId: 'c2',
          role: 'assistant',
          createdAt: newerContentSession.updatedAt,
          snippet: null,
          preview: 'billing search details',
          score: 99,
          ftsRank: null,
          vectorRank: 1,
        },
      }],
      limit: 10,
      sortBy: 'activityDesc',
    });
    expect(results.map((r) => r.session.id)).toEqual(['s2', 's1']);
  });

  it('uses relevance as a tie-breaker for activity sorting', () => {
    const titleSession = session('s1', 'Billing Search', '2026-06-01T00:00:00.000Z');
    const contentSession = session('s2', 'Unrelated', '2026-06-01T00:00:00.000Z');
    const results = mergeConversationSearchResults({
      titleMatches: [{ session: titleSession, score: 10, indices: [0] }],
      contentHits: [{
        session: contentSession,
        hit: {
          messageId: 'm2',
          messageClientId: 'c2',
          role: 'assistant',
          createdAt: contentSession.updatedAt,
          snippet: null,
          preview: 'billing search details',
          score: 99,
          ftsRank: null,
          vectorRank: 1,
        },
      }],
      limit: 10,
      sortBy: 'activityAsc',
    });
    expect(results.map((r) => r.session.id)).toEqual(['s1', 's2']);
  });

  it('merges title and content hits for the same session', () => {
    const target = session('s1', 'Search Settings', '2026-01-01T00:00:00.000Z');
    const results = mergeConversationSearchResults({
      titleMatches: [{ session: target, score: 10, indices: [0] }],
      contentHits: [{
        session: target,
        hit: {
          messageId: 'm1',
          messageClientId: 'c1',
          role: 'user',
          createdAt: target.updatedAt,
          snippet: 'search settings',
          preview: 'search settings preview',
          score: 1,
          ftsRank: 1,
          vectorRank: null,
        },
      }],
      limit: 10,
    });
    expect(results).toHaveLength(1);
    expect(results[0].matchKind).toBe('both');
    expect(results[0].contentHit?.messageClientId).toBe('c1');
    expect(results[0].contentHits.map((hit) => hit.messageClientId)).toEqual(['c1']);
  });

  it('keeps multiple content hit positions for the same session', () => {
    const target = session('s1', 'Search Settings', '2026-01-01T00:00:00.000Z');
    const results = mergeConversationSearchResults({
      titleMatches: [],
      contentHits: [
        {
          session: target,
          hit: {
            messageId: 'm1',
            messageClientId: 'c1',
            role: 'user',
            createdAt: '2026-01-01T00:00:00.000Z',
            snippet: 'older search settings',
            preview: 'older search settings preview',
            score: 1,
            ftsRank: 2,
            vectorRank: null,
          },
        },
        {
          session: target,
          hit: {
            messageId: 'm2',
            messageClientId: 'c2',
            role: 'assistant',
            createdAt: '2026-01-02T00:00:00.000Z',
            snippet: 'newer search settings',
            preview: 'newer search settings preview',
            score: 9,
            ftsRank: 1,
            vectorRank: null,
          },
        },
      ],
      limit: 10,
    });

    expect(results).toHaveLength(1);
    expect(results[0].matchKind).toBe('content');
    expect(results[0].titleScore).toBeNull();
    expect(results[0].contentHit?.messageClientId).toBe('c2');
    expect(results[0].contentHits.map((hit) => hit.messageClientId)).toEqual(['c2', 'c1']);
  });

  it('keeps paging content hits until enough unique sessions are collected', async () => {
    const fetchPage = vi.fn(async ({ offset }: { limit: number; offset: number }) => {
      if (offset === 0) {
        return {
          hits: [
            { sessionId: 's1', messageId: 'm1' },
            { sessionId: 's1', messageId: 'm2' },
          ],
          vectorUsed: true,
          vectorSkipReason: null,
          poolCapped: false,
          nextOffset: 2,
        };
      }
      return {
        hits: [
          { sessionId: 's2', messageId: 'm3' },
        ],
        vectorUsed: false,
        vectorSkipReason: 'fts only',
        poolCapped: true,
        nextOffset: null,
      };
    });

    const result = await collectContentHitsUntilUniqueSessions({
      maxPages: 3,
      pageLimit: 2,
      targetUniqueSessions: 2,
      fetchPage,
    });

    expect(fetchPage).toHaveBeenCalledTimes(2);
    expect(fetchPage.mock.calls.map(([arg]) => arg.offset)).toEqual([0, 2]);
    expect(result.hits.map((hit) => hit.messageId)).toEqual(['m1', 'm2', 'm3']);
    expect(result.vectorUsed).toBe(true);
    expect(result.vectorSkipReason).toBe('fts only');
    expect(result.poolCapped).toBe(true);
  });

  it('extracts readable previews from structured message content', () => {
    expect(textPreview({ text: 'hello', files: [{ path: '/tmp/a.ts' }] })).toContain('hello');
  });

  it('builds user previews from visible text instead of attachment JSON fields', () => {
    const content = {
      text: 'please inspect the billing flow',
      images: [{ url: 'xdt-image://s/a.png', mimeType: 'image/png', originalName: 'diagram.png' }],
      files: [{ name: 'secret-plan.md', path: '/tmp/secret-plan.md' }],
    };

    expect(visibleMessageTextForConversationSearch('user', content)).toBe('please inspect the billing flow');
    expect(normalizeConversationContentPreview('user', content, 'billing')).toMatchObject({
      preview: 'please inspect the billing flow',
      snippet: 'please inspect the billing flow',
      keywordMatchedVisibleText: true,
    });
    expect(normalizeConversationContentPreview('user', content, 'images')).toMatchObject({
      preview: 'please inspect the billing flow',
      snippet: null,
      keywordMatchedVisibleText: false,
    });
    expect(normalizeConversationContentPreview('user', content, 'secret')).toMatchObject({
      preview: 'please inspect the billing flow',
      snippet: null,
      keywordMatchedVisibleText: false,
    });
  });

  it('removes internal Web citation markers from assistant search previews', () => {
    const marker = '\uE200cite\uE202turn17search1\uE202turn17search2\uE201';
    expect(
      visibleMessageTextForConversationSearch('assistant', `结论。${marker}`),
    ).toBe('结论。');
  });

  it('hides synthetic UI trigger rows from search previews and keyword matching', async () => {
    const { UI_ACTION_TRIGGER_PREFIX } = await import('../../../shared/interruptedTurn.js');
    const synthetic = `${UI_ACTION_TRIGGER_PREFIX}Please continue the interrupted task.`;
    expect(visibleMessageTextForConversationSearch('user', synthetic)).toBe('');
    expect(normalizeConversationContentPreview('user', synthetic, 'continue')).toMatchObject({
      preview: '',
      snippet: null,
      keywordMatchedVisibleText: false,
    });
  });

  it('preview / snippet 窗口按码点截，不把 emoji 切成半个代理对', () => {
    const emoji = `${'😀'.repeat(90)}登录`;
    const preview = normalizeConversationContentPreview('user', emoji, '登录', 180);
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    expect(lone.test(preview.preview)).toBe(false);
    expect(preview.snippet && lone.test(preview.snippet)).toBe(false);
    expect(preview.snippet).toContain('登录');
    expect(preview.keywordMatchedVisibleText).toBe(true);
  });

  it('extracts visible AskUser and plan review text for conversation search', () => {
    expect(visibleMessageTextForConversationSearch('ask_user', {
      questions: [{ question: 'Which branch should I use?' }],
      answers: { q0: 'Use main' },
    })).toBe('Which branch should I use? Use main');
    expect(visibleMessageTextForConversationSearch('plan_review', {
      plan: 'Update the search index',
      feedback: 'Keep the UI stable',
    })).toBe('Update the search index Keep the UI stable');
  });

  it('centers snippets on exact phrase and underscore identifier hits instead of earlier sub-tokens', () => {
    const content = `iOS build step ${'a'.repeat(240)} updated ios_build_manifest now`;
    expect(normalizeConversationContentPreview('assistant', content, 'ios_build_manifest', 120).snippet)
      .toContain('ios_build_manifest');
    expect(normalizeConversationContentPreview('assistant', content, '"ios_build_manifest"', 120).snippet)
      .toContain('ios_build_manifest');
    expect(normalizeConversationContentPreview('assistant', 'iOS app build and manifest.json', 'ios_build_manifest', 120))
      .toMatchObject({ snippet: null, keywordMatchedVisibleText: false });

    const dotted = `Build step ${'b'.repeat(240)} edit Directory.Build.targets now`;
    expect(normalizeConversationContentPreview('assistant', dotted, 'Directory.Build.targets', 120).snippet)
      .toContain('Directory.Build.targets');

    expect(normalizeConversationContentPreview('assistant', 'cafe _build', 'cafe\u0301_build', 120))
      .toMatchObject({ snippet: null, keywordMatchedVisibleText: false });
    expect(normalizeConversationContentPreview('assistant', 'check cafe\u0301_build now', 'cafe\u0301_build', 120))
      .toMatchObject({ keywordMatchedVisibleText: true });

    const greek = `${'prefix '.repeat(40)}ΟΣ login error`;
    expect(normalizeConversationContentPreview('assistant', greek, '"ΟΣ login error"', 80))
      .toMatchObject({ keywordMatchedVisibleText: true });
    expect(normalizeConversationContentPreview('assistant', greek, '"ΟΣ login error"', 80).snippet)
      .toContain('ΟΣ login error');

    expect(normalizeConversationContentPreview('assistant', 'check ALİ profile', 'ali', 80))
      .toMatchObject({ keywordMatchedVisibleText: true });
    expect(normalizeConversationContentPreview('assistant', 'check ALİ profile', 'ali', 80).snippet)
      .toContain('ALİ');

    expect(normalizeConversationContentPreview('assistant', 'check ΟΣΑ prefix', 'ΟΣ', 80))
      .toMatchObject({ keywordMatchedVisibleText: true });
    expect(normalizeConversationContentPreview('assistant', 'follow οδος route', 'ΟΔΟΣ', 80))
      .toMatchObject({ keywordMatchedVisibleText: true });
    expect(normalizeConversationContentPreview('assistant', 'follow ΟΔΟΣ route', 'οδοσ', 80))
      .toMatchObject({ keywordMatchedVisibleText: true });
  });

  it.each([
    ['echo', 'echo', '...er echo ta...'],
    ['会话', '会话', '...ker 会话 tai...'],
    ['"red fox"', 'red fox', '...red fox t...'],
    ['echo absent', 'echo', '...er echo ta...'],
  ])('anchors %s without scanning subsequent occurrences', (query, term, snippet) => {
    const content = `marker ${term} tail ${`${term} `.repeat(256)}`;
    const indexOf = vi.spyOn(String.prototype, 'indexOf');
    try {
      const preview = normalizeConversationContentPreview('user', content, query, 10);
      const lookups = indexOf.mock.calls.filter(([needle]) => needle === term);
      expect(preview).toMatchObject({ snippet, keywordMatchedVisibleText: true });
      expect(lookups).toHaveLength(1);
    } finally {
      indexOf.mockRestore();
    }
  });

  it.each([
    ['0000abcdefab9999', 'ab bcde', 4, '...bcde...'],
    ['0000abbcdefab9999', 'ab bcde', 4, '...0abb...'],
    ['0000abxxab bcde9999', 'ab bcde', 7, '...ab bcde...'],
    ['0000😀İxİx9999', '"😀i" "\u0307xİx"', 3, '...İxİ...'],
  ])('preserves phrase priority and original-text overlap for %s', (content, query, max, snippet) => {
    expect(normalizeConversationContentPreview('user', content, query, max).snippet).toBe(snippet);
  });

  it('promotes an existing content-only session when a later hit in that session scores higher', () => {
    const first = session('s1', 'First', '2026-01-02T00:00:00.000Z');
    const second = session('s2', 'Second', '2026-01-01T00:00:00.000Z');
    const results = mergeConversationSearchResults({
      titleMatches: [],
      contentHits: [
        {
          session: first,
          hit: {
            messageId: 'm1',
            messageClientId: 'c1',
            role: 'assistant',
            createdAt: first.updatedAt,
            snippet: null,
            preview: 'partial hit',
            score: 1,
            ftsRank: 1,
            vectorRank: null,
          },
        },
        {
          session: second,
          hit: {
            messageId: 'm2',
            messageClientId: 'c2',
            role: 'assistant',
            createdAt: second.updatedAt,
            snippet: null,
            preview: 'partial hit',
            score: 1,
            ftsRank: 2,
            vectorRank: null,
          },
        },
        {
          session: second,
          hit: {
            messageId: 'm3',
            messageClientId: 'c3',
            role: 'assistant',
            createdAt: second.updatedAt,
            snippet: null,
            preview: 'exact hit',
            score: 101,
            ftsRank: 3,
            vectorRank: null,
          },
        },
      ],
      limit: 10,
    });
    expect(results.map((r) => r.session.id)).toEqual(['s2', 's1']);
  });

  it('keeps all-tokens tier ahead of partial hits even at the tail of a 150-hit pool', () => {
    const partialHits = Array.from({ length: 149 }, (_, index) => {
      const item = session(`partial-${index}`, `Partial ${index}`, '2026-01-01T00:00:00.000Z');
      return {
        session: item,
        hit: {
          messageId: `mp-${index}`,
          messageClientId: `cp-${index}`,
          role: 'assistant' as const,
          createdAt: item.updatedAt,
          snippet: null,
          preview: 'partial hit',
          score: 0.03,
          ftsRank: index + 1,
          vectorRank: 1,
        },
      };
    });
    const allTokensSession = session('all-tokens', 'All Tokens', '2026-01-01T00:00:00.000Z');
    const results = mergeConversationSearchResults({
      titleMatches: [],
      contentHits: [
        ...partialHits,
        {
          session: allTokensSession,
          hit: {
            messageId: 'm-all',
            messageClientId: 'c-all',
            role: 'assistant',
            createdAt: allTokensSession.updatedAt,
            snippet: null,
            preview: 'all tokens hit',
            score: 50.01,
            ftsRank: 150,
            vectorRank: null,
          },
        },
      ],
      limit: 10,
    });
    expect(results[0]?.session.id).toBe('all-tokens');
  });
});
