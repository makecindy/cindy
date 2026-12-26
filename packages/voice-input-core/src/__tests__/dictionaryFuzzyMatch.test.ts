import { describe, expect, it } from 'vitest';

import {
  boundedDamerauLevenshtein,
  buildFuzzyUserDictionaryMatches,
  DictationRefiner,
  type TextModelClient,
} from '../index.js';

type CapturedRequest = Parameters<TextModelClient['requestJson']>[0];

describe('dictionaryFuzzyMatch', () => {
  it('recalls Chinese exact homophones and near-homophones without requiring manual aliases', () => {
    const matches = buildFuzzyUserDictionaryMatches(
      '今天和皇一孟聊了星动网洛还有飞书多维表哥的排期',
      undefined,
      '黄一孟\n心动网络\n飞书多维表格',
    );

    expect(matches).toBeDefined();
    expect(matches).toContain('黄一孟');
    expect(matches).toContain('心动网络');
    expect(matches).toContain('飞书多维表格');
  });

  it('guards 2-character Chinese terms against loose near-homophone false collisions', () => {
    const matches = buildFuzzyUserDictionaryMatches(
      '我们看下星通的数据',
      undefined,
      '心动',
    );

    expect(matches).toBeUndefined();
    expect(buildFuzzyUserDictionaryMatches('讨论国会安排', undefined, '桂花')).toBeUndefined();
  });

  it('still recalls 2-character Chinese terms on exact tone-insensitive pinyin match', () => {
    const matches = buildFuzzyUserDictionaryMatches(
      '先连上新洞看看',
      undefined,
      '心动',
    );

    expect(matches).toContain('心动');
  });

  it('normalizes spaces and punctuation for Latin and mixed compound terms', () => {
    const matches = buildFuzzyUserDictionaryMatches(
      '请把 lite llm 和 next js 升级到最新版本，再测一下 claudecode',
      undefined,
      'LiteLLM\nNext.js\nClaude Code',
    );

    expect(matches).toBeDefined();
    expect(matches).toContain('LiteLLM');
    expect(matches).toContain('Next.js');
    expect(matches).toContain('Claude Code');
  });

  it('only suggests Latin aliases at word boundaries in mixed-language dictation', () => {
    const hints = [
      { term: 'Git', aliases: [{ text: 'get' }] },
      { term: 'Codex', aliases: [{ text: 'code' }] },
      { term: 'Cindy', aliases: [{ text: '辛迪' }] },
    ];

    expect(buildFuzzyUserDictionaryMatches('用 VSCode 打开 target，检查 code2 和 3get', hints))
      .toBeUndefined();

    const matches = buildFuzzyUserDictionaryMatches('用 VSCode 打开 target，再用GET、code和辛迪', hints);
    expect(matches).toContain('“get” 可能是 “Git”');
    expect(matches).toContain('“code” 可能是 “Codex”');
    expect(matches).toContain('“辛迪” 可能是 “Cindy”');
  });

  it('matches bounded Damerau-Levenshtein typos while blocking short-word false positives', () => {
    const hitMatches = buildFuzzyUserDictionaryMatches(
      '把 Kubernets 集群和 Antigrvity 配置同步一下，还有 Claud',
      undefined,
      'Kubernetes\nAntigravity\nClaude',
    );

    expect(hitMatches).toContain('Kubernetes');
    expect(hitMatches).toContain('Antigravity');
    expect(hitMatches).toContain('Claude');

    const falsePositiveCheck = buildFuzzyUserDictionaryMatches(
      'check the codes and stack trace first',
      undefined,
      'Codex\nSlack',
    );
    expect(falsePositiveCheck).toBeUndefined();
  });

  it('integrates fuzzy recall and precedingRefinedText through DictationRefiner while keeping strict schema keys', async () => {
    const capturedRequests: CapturedRequest[] = [];
    const client: TextModelClient = {
      async requestJson<T>(input: CapturedRequest): Promise<T> {
        capturedRequests.push(input);
        return { text: '好的，我们联系黄一孟和 LiteLLM 团队。' } as T;
      },
    };
    const refiner = new DictationRefiner({
      client,
      model: 'auto',
      contextProvider: () => ({
        uiLanguage: 'zh-CN',
        sourceLanguage: 'zh-CN',
        userDictionary: '黄一孟\nLiteLLM',
        selectionBefore: '会议记录：',
      }),
    });

    const result = await refiner.refine({
      text: '好的我们联系皇一孟和 lite llm 团队',
      precedingRefinedText: '先同步下上周结论。',
      runId: 'run-fuzzy',
      segmentIds: ['seg-1'],
    });

    expect(result.accepted).toBe(true);
    expect(capturedRequests).toHaveLength(1);
    const userPayload = capturedRequests[0].user as {
      context?: Record<string, unknown>;
      dictationText: string;
      userDictionaryMatches?: string;
    };
    expect(userPayload.userDictionaryMatches).toContain('黄一孟');
    expect(userPayload.userDictionaryMatches).toContain('LiteLLM');
    expect(userPayload.context?.selectionBefore).toBe('会议记录：先同步下上周结论。');
    expect(Object.keys(userPayload)).toEqual([
      'promptVersion',
      'context',
      'dictationText',
      'userDictionaryMatches',
    ]);
    expect('precedingRefinedText' in (userPayload.context ?? {})).toBe(false);
  });

  it('computes bounded Damerau-Levenshtein accurately across transpositions, bounds, and long inputs', () => {
    expect(boundedDamerauLevenshtein('kubernetes', 'kubernetes', 0)).toBe(0);
    expect(boundedDamerauLevenshtein('kubernetes', 'kubernetse', 0)).toBe(1);
    expect(boundedDamerauLevenshtein('', 'abc', 2)).toBe(3);
    expect(boundedDamerauLevenshtein('', 'ab', 2)).toBe(2);
    expect(boundedDamerauLevenshtein('kubernets', 'kubernetes', 2)).toBe(1);
    expect(boundedDamerauLevenshtein('ukbernetes', 'kubernetes', 1)).toBe(1);
    expect(boundedDamerauLevenshtein('kuberentes', 'kubernetes', 1)).toBe(1);
    expect(boundedDamerauLevenshtein('kubernetse', 'kubernetes', 1)).toBe(1);
    expect(boundedDamerauLevenshtein('ukbernetse', 'kubernetes', 2)).toBe(2);
    expect(boundedDamerauLevenshtein('ukbernetse', 'kubernetes', 1)).toBe(2);
    expect(boundedDamerauLevenshtein('aaa', 'axxxxx', 3)).toBe(4);

    const longBase = `${'ab'.repeat(160)}cd${'ef'.repeat(160)}`;
    const longTransposed = `${'ab'.repeat(160)}dc${'ef'.repeat(160)}`;
    const longTwoEdits = `xb${'ab'.repeat(159)}dc${'ef'.repeat(160)}`;
    expect(boundedDamerauLevenshtein(longBase, longTransposed, 1)).toBe(1);
    expect(boundedDamerauLevenshtein(longBase, longTwoEdits, 2)).toBe(2);
    expect(boundedDamerauLevenshtein(longBase, longTwoEdits, 1)).toBe(2);
  });

  it('recalls 4+ character Chinese terms when the leading character mismatches and avoids cross-run matches', () => {
    const leadingMismatch = buildFuzzyUserDictionaryMatches(
      '先排查阿动网络的网关延迟',
      undefined,
      '心动网络',
    );
    expect(leadingMismatch).toBe('- “阿动网络” 可能是 “心动网络”');

    const secondMismatch = buildFuzzyUserDictionaryMatches(
      '先排查心阿网络的网关延迟',
      undefined,
      '心动网络',
    );
    expect(secondMismatch).toBe('- “心阿网络” 可能是 “心动网络”');

    const splitAcrossRuns = buildFuzzyUserDictionaryMatches(
      '先确认阿动，网络今天很稳',
      undefined,
      '心动网络',
    );
    expect(splitAcrossRuns).toBeUndefined();
  });

  it('preserves first-seen tie-breaking for CJK polyphones and Latin matches across length buckets', () => {
    const cjkTie = buildFuzzyUserDictionaryMatches(
      '先把新洞和欣冻都同步一遍',
      undefined,
      '心动',
    );
    expect(cjkTie).toBe('- “新洞” 可能是 “心动”');

    const polyphoneMatch = buildFuzzyUserDictionaryMatches(
      '请把中庆的分行数据同步过来',
      undefined,
      '重庆',
    );
    expect(polyphoneMatch).toBe('- “中庆” 可能是 “重庆”');

    const latinCrossBucketTie = buildFuzzyUserDictionaryMatches(
      'compare Kubernetess and Kubernets in staging',
      undefined,
      'Kubernetes',
    );
    expect(latinCrossBucketTie).toBe('- “Kubernetess” 可能是 “Kubernetes”');

    const latinTrailingBlockRecall = buildFuzzyUserDictionaryMatches(
      'inspect XubeXnetes cluster health',
      undefined,
      'Kubernetes',
    );
    expect(latinTrailingBlockRecall).toBe('- “XubeXnetes” 可能是 “Kubernetes”');

    const latinNonAsciiAlias = buildFuzzyUserDictionaryMatches(
      'meet at café tomorrow',
      [{ term: 'CoffeeShop', aliases: [{ text: 'café' }] }],
    );
    expect(latinNonAsciiAlias).toBe('- “café” 可能是 “CoffeeShop”');
  });
});
