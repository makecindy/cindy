import { describe, expect, it } from 'vitest';

import {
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
});
