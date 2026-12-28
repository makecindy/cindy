import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import { MODEL_GROUP_LIMITS } from './modelGroups.js';

const reasons = [
  'off', 'unavailable', 'limited', 'belowReserve', 'noVision', 'retryLimit',
  'visited', 'failed', 'auth', 'refused', 'location',
] as const;

export type RecoveryCandidateReason = typeof reasons[number];
export type RecoveryBudget = 'episode' | 'consecutive';
export type ModelGroupRecoveryStop =
  | { stop: 'recovery-budget-exhausted'; budget: RecoveryBudget }
  | { stop: 'candidates-exhausted'; candidates: readonly { modelName: string; reason: RecoveryCandidateReason }[] };

export function readModelGroupRecoveryStop(value: unknown): ModelGroupRecoveryStop | undefined {
  if (!value || typeof value !== 'object') return;
  const { stop, budget, candidates } = value as Record<string, unknown>;
  if (stop === 'recovery-budget-exhausted' && (budget === 'episode' || budget === 'consecutive')) {
    return { stop, budget };
  }
  if (stop !== 'candidates-exhausted' || !Array.isArray(candidates)
    || candidates.length > MODEL_GROUP_LIMITS.candidates ** 2) return;
  const rows = [];
  for (const entry of candidates) {
    if (!entry || !reasons.includes(entry.reason) || typeof entry.modelName !== 'string') return;
    const name = entry.modelName.trim();
    const modelName = name.length <= MODEL_GROUP_LIMITS.field && /^[\p{L}\p{N}][\p{L}\p{N} ._+()/-]*$/u.test(name)
      ? redactSensitiveText(name) : '';
    rows.push({ modelName, reason: entry.reason });
  }
  return { stop, candidates: rows };
}
