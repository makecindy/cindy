import { describe, expect, it } from 'vitest';
import { parseForgeSimulationScenario } from '../ghost/forgeSimulationSchema.js';

type ParsedTurnEnd = {
  data?: {
    usage?: { inputTokens?: number; requests?: Array<{ usage?: { inputTokens?: number }; vendorExtra?: unknown }> };
  };
};
const turnEndOf = (usage: unknown): ParsedTurnEnd | null =>
  parseForgeSimulationScenario(scenarioWith(usage)) as ParsedTurnEnd | null;

const scenarioWith = (usage: unknown) => ({
  kind: 'event' as const,
  name: 'did-turn-end',
  data: {
    agent: 'agent-1',
    durationMs: 1200,
    endReason: 'completed' as const,
    usage,
  },
});

describe('forgeSimulationSchema did-turn-end usage.requests', () => {
  it('accepts Pi/CC/ACP row shapes including nested usage and extra passthrough fields', () => {
    const rows = turnEndOf({
      inputTokens: 100,
      requests: [
        { inputTokens: 60, outputTokens: 20, model: 'glm-5.4', priceVariant: 'cn-north' },
        { inputTokens: 40, outputTokens: 10, cacheReadTokens: 8, cacheCreateTokens: 2, cacheCreate1hTokens: 1, reasoningTokens: 5 },
        { inputTokens: 30, outputTokens: 9, usageModel: 'm', usage: { inputTokens: 30, outputTokens: 9, cacheCreationTokens: 4 }, complete: true, requestBoundaryUnknown: false, vendorExtra: { x: 1 } },
      ],
    })?.data?.usage?.requests;
    expect(rows).toHaveLength(3);
    expect(rows?.[2]?.usage?.inputTokens).toBe(30);
    expect(rows?.[2]?.vendorExtra).toEqual({ x: 1 });
  });

  it('rejects requests that is not an array of objects', () => {
    expect(turnEndOf({ requests: 'nope' })).toBeNull();
    expect(turnEndOf({ requests: [42] })).toBeNull();
    expect(turnEndOf({ requests: [{ inputTokens: -1 }] })).toBeNull();
  });

  it('still accepts the aggregate-only payload and rejects unknown usage keys', () => {
    expect(turnEndOf({ inputTokens: 5 })?.data?.usage?.inputTokens).toBe(5);
    expect(parseForgeSimulationScenario(scenarioWith({ unknownUsageField: 1 }))).toBeNull();
  });
});
