import type { ResolvedModelCost, TurnTokenDeltas } from './turnCostCalculator.js';
import type { CompanyTokenCounts } from './companyTokenQueue.js';

export type CompanyModelTokens = CompanyTokenCounts & { model: string };
export type CaptureCompanyUsage = (samples: readonly CompanyModelTokens[]) => void;

export function companyModelTokens(model: string, usage: TurnTokenDeltas): CompanyModelTokens {
  return {
    model,
    input: usage.inputTokens,
    output: usage.outputTokens,
    cacheRead: usage.cacheReadTokens,
    cacheWrite: usage.cacheCreateTokens,
  };
}

export function claudeCompanyTokens(rows: readonly ResolvedModelCost[]): CompanyModelTokens[] {
  return rows
    .filter(row => row.source !== 'gateway')
    .map(row => companyModelTokens(row.pricingModel ?? row.model, row.deltas));
}

let capture: (() => CaptureCompanyUsage | undefined) | undefined;

export function installCompanyUsageCapture(factory: () => CaptureCompanyUsage | undefined) {
  capture = factory;
}
export function startCompanyUsage() {
  return capture?.();
}

const turns = new WeakMap<object, { record: CaptureCompanyUsage; generation?: number }>();
export function beginCompanyTurn(
  context: object,
  providerId: string | undefined | null,
  kind: CompanyAgent,
  generation?: number,
) {
  turns.delete(context);
  const record = startCompanyUsage();
  if (record && (providerId ? execution?.direct(providerId, kind) : kind !== 'acp')) {
    turns.set(context, { record, generation });
  }
}
export function takeCompanyTurn(context: object, generation?: number) {
  const turn = turns.get(context);
  if (!turn || turn.generation !== generation) return;
  turns.delete(context);
  return turn.record;
}

export interface CompanyExecutionChallenge {
  nonce: string;
  recipient: string;
}
type CompanyAgent = 'claude-code' | 'codex' | 'pi' | 'acp';
interface ExecutionReporting {
  direct(providerId: string, kind: CompanyAgent): boolean;
  directByokPlugin?(providerId: string): boolean;
  available(): boolean;
  challenge(nonce: string): CompanyExecutionChallenge | null;
  issue(challenge: CompanyExecutionChallenge): Promise<string | null>;
  redeem(
    nonce: string,
    grant: string,
  ): Promise<{ receipt: string; record: CaptureCompanyUsage } | undefined>;
}
let execution: ExecutionReporting | undefined;
export function installExecutionReporting(service: ExecutionReporting | undefined) {
  execution = service;
}
export function companyExecutionReporting() {
  return execution;
}
