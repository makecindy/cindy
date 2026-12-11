import { describe, expect, it } from 'vitest';

import { promptRecommendationAgentKind } from '../promptRecommendationAgentKind';

describe('promptRecommendationAgentKind', () => {
  it('已确认的 ACP 会话（runtimeAgentKind 为 null）返回 acp', () => {
    expect(
      promptRecommendationAgentKind({ isPluginEngineSession: true, runtimeAgentKind: null }),
    ).toBe('acp');
  });

  it('内置引擎会话返回 runtimeAgentKind', () => {
    expect(
      promptRecommendationAgentKind({ isPluginEngineSession: false, runtimeAgentKind: 'codex' }),
    ).toBe('codex');
    expect(
      promptRecommendationAgentKind({ isPluginEngineSession: false, runtimeAgentKind: 'claude-code' }),
    ).toBe('claude-code');
    expect(
      promptRecommendationAgentKind({ isPluginEngineSession: false, runtimeAgentKind: 'pi' }),
    ).toBe('pi');
  });

  it('会话信息未就绪时返回 null（等待，不补默认值）', () => {
    expect(
      promptRecommendationAgentKind({ isPluginEngineSession: false, runtimeAgentKind: null }),
    ).toBeNull();
    expect(
      promptRecommendationAgentKind({ isPluginEngineSession: false, runtimeAgentKind: undefined }),
    ).toBeNull();
  });

  it('插件引擎会话优先于 runtimeAgentKind', () => {
    expect(
      promptRecommendationAgentKind({ isPluginEngineSession: true, runtimeAgentKind: 'claude-code' }),
    ).toBe('acp');
  });
});
