import { z } from 'zod';

const label = z.string().min(1).max(256);
const text = z.string().max(8192);
const count = z.number().int().nonnegative();
const jsonObject = z.record(z.string(), z.unknown());
const engine = z.enum(['claude-code', 'codex', 'pi']);
const memoryType = z.enum(['user', 'feedback', 'project', 'reference']);
const route = z.strictObject({
  agentKind: z.enum(['cc', 'codex', 'pi']),
  model: label,
  providerId: label,
  effort: label.optional(),
  fastMode: z.union([z.boolean(), z.literal('ultrafast')]).optional(),
});

const reply = z.union([z.literal('timeout'), z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal(['allow', 'skip', 'block']), reason: label.optional() }),
  z.strictObject({ action: z.literal('route'), route, reason: label.optional() }),
  z.strictObject({ action: z.literal('transform'), request: jsonObject }),
  z.strictObject({ action: z.literal('context'), blocks: z.array(z.strictObject({ id: label, text })).max(32) }),
  z.strictObject({ action: z.literal('memories'), entries: z.array(z.strictObject({
    id: label, title: label, content: text, type: memoryType.optional(),
  })).max(50) }),
  z.strictObject({ action: z.literal('tool'), tool: z.strictObject({
    decision: z.enum(['deny', 'ask']).optional(), reason: label.optional(), additionalContext: text.optional(),
    input: jsonObject.optional(), result: z.unknown().optional(),
  }) }),
])]);

const event = {
  kind: z.literal('event'),
  runtime: z.enum(['running', 'asleep']).optional(),
};
const turn = { agent: label, model: label.optional() };
const requestIdentity = { requestId: label.optional(), requestStartedAt: count.optional() };
const usageSegment = z.strictObject({
  ...requestIdentity,
  agentRole: z.enum(['main', 'subagent']).optional(),
  subagentId: label.optional(), usageId: label.optional(), includedInTurnTotal: z.boolean().optional(),
  inputTokens: count.optional(), outputTokens: count.optional(),
  cacheReadTokens: count.optional(), cacheCreationTokens: count.optional(),
  cacheCreate1hTokens: count.optional(), reasoningTokens: count.optional(),
  model: text.optional(), modelConfirmed: z.boolean().optional(),
  complete: z.boolean().optional(), requestBoundaryUnknown: z.boolean().optional(),
});
const eventScenario = z.discriminatedUnion('name', [
  z.strictObject({ ...event, name: z.literal('did-subagent-usage'), data: z.strictObject({
    ...turn, requests: z.array(usageSegment.extend({
      agentRole: z.literal('subagent'), subagentId: label, usageId: label, includedInTurnTotal: z.literal(false),
    })).min(1),
  }) }),
  z.strictObject({ ...event, name: z.literal('did-remote-usage'), data: z.strictObject({
    agent: label, usage: z.strictObject({
      inputTokens: count.optional(), outputTokens: count.optional(),
      cacheReadTokens: count.optional(), cacheCreationTokens: count.optional(),
    }),
  }) }),
  z.strictObject({ ...event, name: z.literal('did-turn-start'), data: z.strictObject(turn) }),
  z.strictObject({ ...event, name: z.literal('did-turn-end'), data: z.strictObject({
    ...turn, turnStartedAt: count.optional(), durationMs: count, endReason: z.enum(['completed', 'interrupted', 'error']),
    usage: z.strictObject({
      segmentsComplete: z.boolean().optional(),
      inputTokens: count.optional(), outputTokens: count.optional(),
      cacheReadTokens: count.optional(), cacheCreationTokens: count.optional(),
      requests: z.array(usageSegment).optional(),
    }).optional(),
  }) }),
  z.strictObject({ ...event, name: z.literal(['did-session-created', 'did-session-archived', 'did-session-switched',
    'did-thinking-start', 'did-thinking-end', 'did-approval-start', 'did-approval-end',
    'did-user-input-start', 'did-user-input-end']), data: z.strictObject({}) }),
  z.strictObject({ ...event, name: z.literal('did-message-created'), data: z.strictObject({
    role: z.enum(['user', 'assistant']), content: text,
  }) }),
  z.strictObject({ ...event, name: z.literal('did-task-state-changed'), data: z.strictObject({ state: jsonObject }) }),
  z.strictObject({ ...event, name: z.literal('did-tool-execution'), data: z.strictObject({
    eventType: label, source: label.optional(), payload: z.json(), truncated: z.literal(true).optional(),
  }) }),
  z.strictObject({ ...event, name: z.literal('did-native-recovery'), data: z.strictObject({
    engine, nativeEvent: label, metadata: z.record(z.string(), z.union([label, z.number(), z.boolean()])),
  }) }),
]);

const control = {
  kind: z.literal('control-point'),
  selection: z.enum(['task', 'default', 'none']).optional(),
  onFailure: z.enum(['allow', 'block', 'skip', 'skip-optimization']).optional(),
  reply,
};
const call = { engine, toolName: label, input: jsonObject };
const controlScenario = z.discriminatedUnion('name', [
  z.strictObject({ ...control, name: z.literal('will-schedule-run'), data: z.strictObject({
    name: label.optional(), prompt: text, executionMode: z.enum(['agent', 'script']).optional(),
    trigger: z.enum(['manual', 'cron', 'interval', 'once']).optional(),
  }) }),
  z.strictObject({ ...control, name: z.literal('will-start-task'), data: z.strictObject({
    modelId: label, text, attachmentCount: count, route,
  }) }),
  z.strictObject({ ...control, name: z.literal('will-start-turn'), data: z.strictObject({
    route, text: text.optional(), attachmentCount: count.optional(),
  }) }),
  z.strictObject({ ...control, name: z.literal('will-model-request'), data: z.discriminatedUnion('phase', [
    z.strictObject({ phase: z.literal('select'), route }),
    z.strictObject({ phase: z.literal('payload'), route, ...requestIdentity, request: jsonObject }),
  ]) }),
  z.strictObject({ ...control, name: z.literal('will-compose-context'), data: z.strictObject({ text }) }),
  z.strictObject({ ...control, name: z.literal('will-search-memory'), data: z.strictObject({
    query: text, type: memoryType.optional(), limit: z.number().int().min(1).max(100),
  }) }),
  z.strictObject({ ...control, name: z.literal('will-tool-call'), data: z.strictObject(call) }),
  z.strictObject({ ...control, name: z.literal('did-tool-result'), data: z.strictObject({
    ...call, result: z.json(), isError: z.boolean().optional(),
  }) }),
]);

const scenarioSchema = z.union([eventScenario, controlScenario]);
export type ForgeSimulationScenario = z.infer<typeof scenarioSchema>;

export function parseForgeSimulationScenario(value: unknown) {
  try {
    const json = JSON.stringify(value);
    if (!json || json.length > 32_768) return null;
    const parsed = JSON.parse(json, (key, data) => {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') throw new Error('Reserved key');
      return data;
    });
    const result = scenarioSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}
