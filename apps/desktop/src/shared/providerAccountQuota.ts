import { GHOST_HARNESS_MODELS_MAX, isGhostHarnessModelId } from '@cindy/plugin-protocol';
import { z } from 'zod';
import { isAccountProviderIdShape } from './subscriptionAccounts.js';

const querySchema = z.object({ providerId: z.custom<string>(isAccountProviderIdShape).optional() }).strict();

export function parseProviderAccountUsageQuery(raw: unknown) {
  const query = querySchema.safeParse(raw);
  return query.success ? query.data : null;
}

const accountId = z.string().regex(/^(?:default|cindy-[a-f0-9]{12}-[a-f0-9-]{36})$/);
export function publicQuotaAccountId(value: unknown): string | undefined {
  return accountId.safeParse(value).data;
}

const timestamp = z.number().int().positive().nullable();
export const providerQuotaBalance = z.object({
  unit: z.enum(['credits', 'tokens', 'premiumRequests', 'chatRequests', 'completions']),
  remaining: z.number().nonnegative(),
  total: z.number().nonnegative().nullable(),
  resetsAtMs: timestamp,
  expiresAtMs: z.number().int().positive().optional(),
});

const window = z.object({
  kind: z.enum(['session', 'week', 'scoped', 'period', 'custom']),
  label: z.string().max(256).nullable(),
  models: z.array(z.custom<string>(isGhostHarnessModelId)).max(GHOST_HARNESS_MODELS_MAX).optional(),
  usedPercent: z.number().min(0).max(100).nullable(),
  windowMinutes: z.number().positive().nullable(),
  resetsAtMs: timestamp,
  expiresAtMs: timestamp.optional(),
  allowance: z.object({
    remaining: z.number(),
    total: z.number(),
    unit: z.enum(['credits', 'tokens']),
  }).optional(),
});

const resultSchema = z.object({
  status: z.enum(['available', 'stale', 'unavailable']),
  accounts: z.array(z.object({
    providerId: z.string().min(1).max(300),
    accountId: accountId.optional(),
    status: z.enum(['available', 'unlimited', 'stale', 'unavailable']),
    updatedAtMs: timestamp,
    windows: z.array(window),
    balances: z.array(z.object({ currency: z.string().regex(/^[A-Z]{3}$/), amount: z.number() })),
    quotaBalances: z.array(providerQuotaBalance).optional(),
    unlimitedResetsAtMs: timestamp.optional(),
    credits: z.number().nullable(),
    creditsUnlimited: z.boolean().nullable(),
    prepaidUsd: z.number().nullable(),
  })),
});

export type ProviderAccountQuotaResult = z.infer<typeof resultSchema>;

export function parseProviderAccountUsage(raw: unknown, providerId?: string): ProviderAccountQuotaResult | null {
  const result = resultSchema.safeParse(raw);
  if (!result.success || (providerId && result.data.accounts.some(row => row.providerId !== providerId))) return null;
  return result.data;
}
