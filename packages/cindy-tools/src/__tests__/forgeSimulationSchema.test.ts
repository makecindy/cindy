import { describe, expect, it } from 'vitest';
import { parseForgeSimulationScenario } from '../ghost/forgeSimulationSchema.js';

type ParsedTurnEnd = {
  data?: {
    usage?: { inputTokens?: number; requests?: Array<Record<string, unknown>> };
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
  it('accepts whitelisted flat rows and rejects engine-internal fields', () => {
    const rows = turnEndOf({
      inputTokens: 100,
      requests: [
        { inputTokens: 60, outputTokens: 20, model: 'glm-5.4', complete: true },
        { inputTokens: 40, outputTokens: 10, cacheReadTokens: 8, cacheCreationTokens: 2, cacheCreate1hTokens: 1, reasoningTokens: 5 },
        { inputTokens: 30, outputTokens: 9, model: 'm', modelConfirmed: true, requestBoundaryUnknown: false },
      ],
    })?.data?.usage?.requests;
    expect(rows).toHaveLength(3);
    expect(rows?.[1]).toEqual({
      inputTokens: 40,
      outputTokens: 10,
      cacheReadTokens: 8,
      cacheCreationTokens: 2,
      cacheCreate1hTokens: 1,
      reasoningTokens: 5,
    });
    expect(
      turnEndOf({
        inputTokens: 100,
        requests: [{ inputTokens: 60, priceVariant: 'cn-north' }],
      }),
    ).toBeNull();
    expect(
      turnEndOf({
        inputTokens: 100,
        requests: [{ inputTokens: 60, usage: { inputTokens: 60 }, usageModel: 'm' }],
      }),
    ).toBeNull();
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
