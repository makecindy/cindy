import { unifiedModelKeyId } from '@cindy/model-providers';

export const OWNER_TOKEN_LIMIT_UNREADABLE = 'Owner token limit could not be read';
export const PROVIDER_SHARE_MEMBER_TOKEN_LIMIT_MAX = 1_000_000_000_000;
export const MEMBER_TOKEN_LIMIT_UNITS = ['B', 'M', 'K', 'token'] as const;
export type MemberTokenLimitUnit = typeof MEMBER_TOKEN_LIMIT_UNITS[number];

export interface ProviderShareBudgetRule {
  id: string;
  models: string[];
  maxPercent: number;
}
export interface ProviderShareMemberBudget {
  basis: 'member-input-output-7d';
  enabled: boolean;
  recommendedModel: string | null;
  rules: ProviderShareBudgetRule[];
}
export interface ProviderShareMemberTokenLimit {
  basis: 'member-input-output-30d';
  enabled: boolean;
  maxTokens: number;
}
export type ProviderShareBudgetState = 'recorded' | 'empty' | 'unavailable';
export interface ProviderShareBudgetStatus {
  state: ProviderShareBudgetState;
  enabled: boolean;
  windowStart: string;
  windowEnd: string;
  nextWindowAt: number;
  totalTokens: number | null;
  modelUsage?: Array<{ model: string; tokens: number }>;
  rules: Array<{ id: string; models: string[]; tokens: number | null; usedPercent: number | null; limitPercent: number; wouldBlock: boolean; blocked: boolean }>;
  recommendedModel: string | null;
}
export interface ProviderShareMemberTokenLimitStatus {
  state: ProviderShareBudgetState;
  enabled: boolean;
  windowStart: string;
  windowEnd: string;
  nextWindowAt: number;
  usedTokens: number | null;
  limitTokens: number | null;
  wouldBlock: boolean;
  blocked: boolean;
}
export interface ProviderShareMemberTokenLimitView {
  version: 1;
  providerName?: string;
  tokenLimit: ProviderShareMemberTokenLimit | null;
  status: ProviderShareMemberTokenLimitStatus;
}
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const identifier = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 512 && value.trim() === value;
const percent = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 100;
export function isProviderShareMemberBudget(value: unknown): value is ProviderShareMemberBudget {
  if (!record(value) || value.basis !== 'member-input-output-7d' || typeof value.enabled !== 'boolean'
    || !(value.recommendedModel === null || identifier(value.recommendedModel))
    || !Array.isArray(value.rules) || value.rules.length > 32) return false;
  const ids = new Set<string>();
  const models = new Set<string>();
  for (const rule of value.rules) {
    if (!record(rule) || !identifier(rule.id) || ids.has(rule.id) || !percent(rule.maxPercent)
      || !Array.isArray(rule.models) || rule.models.length !== 1) return false;
    ids.add(rule.id);
    const model = rule.models[0];
    if (!identifier(model) || models.has(unifiedModelKeyId(model))) return false;
    models.add(unifiedModelKeyId(model));
  }
  return true;
}
export function isProviderShareMemberTokenLimit(value: unknown): value is ProviderShareMemberTokenLimit {
  return record(value)
    && value.basis === 'member-input-output-30d'
    && typeof value.enabled === 'boolean'
    && typeof value.maxTokens === 'number'
    && Number.isSafeInteger(value.maxTokens)
    && value.maxTokens >= 1
    && value.maxTokens <= PROVIDER_SHARE_MEMBER_TOKEN_LIMIT_MAX;
}
export function hasActiveMemberBudgetRestriction(rule: {
  memberBudget?: { enabled: boolean; rules: readonly unknown[] } | null;
  memberTokenLimit?: { enabled: boolean; maxTokens?: number } | null;
} | null | undefined): boolean {
  return !!(rule?.memberBudget?.enabled && rule.memberBudget.rules.length) || !!rule?.memberTokenLimit?.enabled;
}
export function isMemberBudgetPaused(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return message.includes('[REMOTE_AGENT_MEMBER_BUDGET_PAUSED]');
}
export function isMemberTokenLimitPaused(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return message.includes('[REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED]');
}
const UNIT_DECIMALS: Record<MemberTokenLimitUnit, number> = { token: 0, K: 3, M: 6, B: 9 };
export function parseMemberTokenLimitInput(raw: string, unit: MemberTokenLimitUnit): number | null {
  const trimmed = raw.trim();
  const match = /^(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) return null;
  const decimals = UNIT_DECIMALS[unit];
  const whole = match[1]!;
  const fraction = (match[2] ?? '').replace(/0+$/, '');
  if (fraction.length > decimals) return null;
  const padded = fraction.padEnd(decimals, '0');
  const combined = BigInt(whole + padded);
  if (combined < 1n || combined > BigInt(PROVIDER_SHARE_MEMBER_TOKEN_LIMIT_MAX)) return null;
  return Number(combined);
}
export function formatMemberTokenLimitInput(tokens: number): { value: string; unit: MemberTokenLimitUnit } {
  const scale = (divisor: number, unit: MemberTokenLimitUnit) => {
    const scaled = tokens / divisor;
    const text = Number.isInteger(scaled) ? String(scaled) : scaled.toFixed(2).replace(/\.?0+$/, '');
    return { value: text, unit };
  };
  if (tokens >= 1_000_000_000 && tokens % 10_000_000 === 0) return scale(1_000_000_000, 'B');
  if (tokens >= 1_000_000 && tokens % 10_000 === 0) return scale(1_000_000, 'M');
  if (tokens >= 1_000 && tokens % 10 === 0) return scale(1_000, 'K');
  return { value: String(tokens), unit: 'token' };
}
