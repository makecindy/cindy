import {
  profileModelListed,
  profileModelValue,
  resolveProviderCompatibilityProfile,
  type CompatibilityHarness,
} from '@cindy/model-compat';
import { effortRank, type CatalogModel, type Effort } from '@cindy/model-providers';
import { createHash } from 'node:crypto';

export type UtilityProviderWire = 'chat-completions' | 'anthropic-messages' | 'responses';

export type UtilityReasoningRung =
  | { kind: 'off' }
  | { kind: 'effort'; effort: string }
  | { kind: 'omit' };

export type UtilityReasoningDeclaration =
  | { kind: 'declared'; efforts: readonly string[] }
  | { kind: 'undeclared' }
  | { kind: 'no-reasoning' };

export type UtilityRequestStep = {
  wire: UtilityProviderWire;
  rung: UtilityReasoningRung;
  minimalBody?: boolean;
  gatewayNative?: boolean;
};

const UNKNOWN_MODEL_EFFORT = 'low';

export const MAX_REASONING_REQUESTS = 4;

export function supportsXaiReasoning(model: string): boolean {
  const normalized = model.replace(/^xai\//, '');
  return !(normalized.startsWith('grok-code') || normalized.startsWith('grok-build'));
}

export function utilityReasoningDeclaration(
  model: Pick<CatalogModel, 'efforts' | 'reasoning' | 'userModelConfig'> | undefined,
): UtilityReasoningDeclaration {
  if (model?.reasoning === false || model?.userModelConfig?.reasoning === false) {
    return { kind: 'no-reasoning' };
  }
  if (!model || !Array.isArray(model.efforts) || model.efforts.length === 0) return { kind: 'undeclared' };
  const efforts = [...new Set(model.efforts)].sort(
    (a, b) => effortRank(a as Effort) - effortRank(b as Effort),
  );
  return { kind: 'declared', efforts };
}

export function compatMarksNoReasoning(input: {
  wire: UtilityProviderWire;
  harness: CompatibilityHarness;
  upstreamBase: string;
  model: string;
}): boolean {
  if (input.wire === 'anthropic-messages') return false;
  const profile = resolveProviderCompatibilityProfile({
    harness: input.harness,
    protocol: input.wire === 'responses' ? 'openai-responses' : 'openai-chat',
    upstreamBase: input.upstreamBase,
    model: input.model,
  });
  return Boolean(profile && profileModelListed(profile.noReasoningModels, input.model));
}

export function compatHasReasoningOff(input: {
  harness: CompatibilityHarness;
  upstreamBase: string;
  model: string;
}): boolean {
  const profile = resolveProviderCompatibilityProfile({
    harness: input.harness,
    protocol: 'openai-chat',
    upstreamBase: input.upstreamBase,
    model: input.model,
  });
  if (!profile) return false;
  if (profile.reasoningWireFormat === 'gateway-object') return true;
  const wireMap = profileModelValue(profile.modelReasoningEffortMap, input.model) ?? profile.reasoningEffortMap;
  return typeof wireMap === 'object' && wireMap !== null && Object.hasOwn(wireMap, 'none');
}

export function utilityReasoningRungs(
  wire: UtilityProviderWire,
  declaration: UtilityReasoningDeclaration,
): UtilityReasoningRung[] {
  if (declaration.kind === 'no-reasoning') return [{ kind: 'omit' }];
  const off: UtilityReasoningRung[] = wire === 'responses' ? [] : [{ kind: 'off' }];
  if (declaration.kind === 'declared') {
    return [
      ...off,
      ...declaration.efforts.slice(0, 2).map((effort) => ({ kind: 'effort' as const, effort })),
    ];
  }
  return [...off, { kind: 'effort', effort: UNKNOWN_MODEL_EFFORT }, { kind: 'omit' }];
}

export function utilityReasoningRungKey(rung: UtilityReasoningRung): string {
  return rung.kind === 'effort' ? `effort:${rung.effort}` : rung.kind;
}

export function utilityRequestStepKey(step: UtilityRequestStep): string {
  return `${step.wire}|${utilityReasoningRungKey(step.rung)}${step.minimalBody ? '|minimal' : ''}`;
}

export type UtilityReasoningMode =
  | { kind: 'ladder'; declaration: UtilityReasoningDeclaration }
  | { kind: 'fixed'; rung: UtilityReasoningRung };

export function buildUtilityRequestPlan(input: {
  wire: UtilityProviderWire;
  mode: UtilityReasoningMode;
  chatFallback?: boolean;
  minimalBodyFallback?: boolean;
}): UtilityRequestStep[] {
  const { wire, mode } = input;
  const withChatFallback = input.chatFallback === true && wire !== 'chat-completions';
  const steps: UtilityRequestStep[] = [];
  if (mode.kind === 'fixed') {
    const nativeRung: UtilityReasoningRung =
      wire === 'anthropic-messages' && mode.rung.kind === 'effort' ? { kind: 'omit' } : mode.rung;
    steps.push({ wire, rung: nativeRung, ...(withChatFallback ? { gatewayNative: true } : {}) });
    if (withChatFallback) steps.push({ wire: 'chat-completions', rung: mode.rung });
  } else {
    const nativeRungs = utilityReasoningRungs(wire, mode.declaration);
    for (const rung of nativeRungs) {
      steps.push({ wire, rung, ...(withChatFallback ? { gatewayNative: true } : {}) });
    }
    if (withChatFallback) {
      const chatRungs = utilityReasoningRungs('chat-completions', mode.declaration);
      const startKey = utilityReasoningRungKey(nativeRungs[0]!);
      const start = Math.max(0, chatRungs.findIndex((rung) => utilityReasoningRungKey(rung) === startKey));
      for (const rung of chatRungs.slice(start)) steps.push({ wire: 'chat-completions', rung });
    }
  }
  if (input.minimalBodyFallback && wire !== 'anthropic-messages') {
    steps.push({ wire, rung: { kind: 'omit' }, minimalBody: true });
  }
  return steps;
}

export function nextUtilityRequestStep(
  steps: readonly UtilityRequestStep[],
  index: number,
  status: number,
): number | null {
  const step = steps[index];
  if (!step) return null;
  if (status === 404) {
    if (!step.gatewayNative) return null;
    const chat = steps.findIndex((candidate, i) => i > index && candidate.wire === 'chat-completions');
    if (chat < 0) return null;
    const sameRung = steps.findIndex((candidate, i) =>
      i >= chat
      && candidate.wire === 'chat-completions'
      && utilityReasoningRungKey(candidate.rung) === utilityReasoningRungKey(step.rung));
    return sameRung >= 0 ? sameRung : chat;
  }
  if (status !== 400 && status !== 422) return null;
  return index + 1 < steps.length ? index + 1 : null;
}

export function isUtilityParameterRejection(step: UtilityRequestStep | undefined, status: number): boolean {
  return status === 400 || status === 422 || (status === 404 && step?.gatewayNative === true);
}

const rememberedSteps = new Map<string, string>();
const REMEMBERED_STEP_LIMIT = 256;

export function utilityReasoningMemoryKey(parts: {
  providerId: string;
  agentKind: string;
  model: string;
  wire: UtilityProviderWire;
  mode: UtilityReasoningMode;
  routeRevision: number;
  ownerScope: string;
}): string {
  const mode = parts.mode.kind === 'ladder' ? 'ladder' : `fixed:${utilityReasoningRungKey(parts.mode.rung)}`;
  return JSON.stringify([
    parts.providerId,
    parts.agentKind,
    parts.model,
    parts.wire,
    mode,
    parts.routeRevision,
    parts.ownerScope,
  ]);
}

export function scopeUtilityMemoryKey(
  memoryKey: string,
  steps: readonly UtilityRequestStep[],
  endpoints: Partial<Record<UtilityProviderWire, string>>,
): string {
  const wires = [...new Set(steps.map((step) => step.wire))].sort();
  const routes = wires.map((wire) => {
    const endpoint = endpoints[wire];
    if (!endpoint) return [wire, ''];
    const withoutFragment = endpoint.split('#', 1)[0]!;
    return [wire, createHash('sha256').update(withoutFragment).digest('hex')];
  });
  return JSON.stringify([memoryKey, routes, steps.map(utilityRequestStepKey)]);
}

export function rememberedUtilityStepIndex(
  memoryKey: string | undefined,
  steps: readonly UtilityRequestStep[],
): number {
  if (!memoryKey) return 0;
  const remembered = rememberedSteps.get(memoryKey);
  if (!remembered) return 0;
  return Math.max(0, steps.findIndex((step) => utilityRequestStepKey(step) === remembered));
}

export function rememberUtilityStep(memoryKey: string | undefined, step: UtilityRequestStep): void {
  if (!memoryKey || step.minimalBody) return;
  rememberedSteps.delete(memoryKey);
  if (rememberedSteps.size >= REMEMBERED_STEP_LIMIT) {
    const oldest = rememberedSteps.keys().next().value;
    if (oldest !== undefined) rememberedSteps.delete(oldest);
  }
  rememberedSteps.set(memoryKey, utilityRequestStepKey(step));
}

export function forgetUtilityStep(memoryKey: string | undefined): void {
  if (memoryKey) rememberedSteps.delete(memoryKey);
}

export function resetUtilityReasoningMemory(): void {
  rememberedSteps.clear();
}
