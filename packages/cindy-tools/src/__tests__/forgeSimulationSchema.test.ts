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
  it('separates child receipts from included turn rows and rejects raw identifiers', () => {
    const row = {
      agentRole: 'subagent', subagentId: 'child', usageId: 'row', includedInTurnTotal: false,
      inputTokens: 5, requestId: 'request-2', previousRequestId: 'request-1',
    };
    const parse = (request: unknown) => parseForgeSimulationScenario({
      kind: 'event', name: 'did-subagent-usage', data: { agent: 'codex', requests: [request] },
    });
    expect(parse(row)?.data).toEqual({ agent: 'codex', requests: [row] });
    expect(parse({ ...row, threadId: 'private' })).toBeNull();
    expect(parse({ ...row, includedInTurnTotal: true })).toBeNull();
    expect(turnEndOf({ requests: [{ ...row, includedInTurnTotal: true }] })).toBeTruthy();
  });

  it('accepts the same request identity on payload and usage only, with optional coverage and turn time', () => {
    const identity = { requestId: 'request-1', requestStartedAt: 101 };
    const scenario = scenarioWith({
      segmentsComplete: false,
      requests: [{ ...identity, inputTokens: 12, previousRequestId: 'previous-request' }],
    });
    const result = { ...scenario, data: { ...scenario.data, turnStartedAt: 100 } };
    expect(parseForgeSimulationScenario(result)).toEqual(result);
    const route = { agentKind: 'codex', model: 'm', providerId: 'p' };
    const control = { kind: 'control-point', name: 'will-model-request', reply: { action: 'allow' } };
    const data = { phase: 'payload', route, request: {}, ...identity };
    expect(parseForgeSimulationScenario({ ...control, data })).toEqual({ ...control, data });
    expect(parseForgeSimulationScenario({ ...control, data: { ...data, previousRequestId: 'previous-request' } })).toBeNull();
    expect(parseForgeSimulationScenario({ ...control, data: { phase: 'select', route, ...identity } })).toBeNull();
    expect(parseForgeSimulationScenario({ ...control, data: { ...data, responseId: 'hidden' } })).toBeNull();
    expect(parseForgeSimulationScenario({ ...control, data: { ...data, requestStartedAt: -1 } })).toBeNull();
    expect(parseForgeSimulationScenario({ ...result, data: { ...result.data, turnStartedAt: 0.1 } })).toBeNull();
    expect(turnEndOf({ requests: [{ ...identity, id: 'internal' }] })).toBeNull();
    expect(turnEndOf({ requests: [{ ...identity, requestId: '' }] })).toBeNull();
    expect(turnEndOf({ requests: [{ ...identity, previousRequestId: '' }] })).toBeNull();
    expect(turnEndOf({ segmentsComplete: 'false' })).toBeNull();
  });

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
