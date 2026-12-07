import { z } from 'zod';

export const companionTaskEffortSchema = z.enum(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']).optional();

export const companionTaskModelSchema = z.strictObject({
  agentKind: z.enum(['claude-code', 'codex', 'pi', 'acp']),
  model: z.string().trim().min(1).max(512),
  providerId: z.string().trim().min(1).max(512),
  effort: companionTaskEffortSchema,
}).nullable();

export type CompanionTaskModel = NonNullable<z.infer<typeof companionTaskModelSchema>>;
