import { z } from 'zod';

export const CLOUD_PERSONALIZATION_CHANNEL = 'cloud:personalization:v1';
export const CLOUD_USER_PROMPT_MAX_LENGTH = 8000;
export const CLOUD_LEGACY_USER_PROMPT_MAX_LENGTH = 16 * 1024 * 1024;

const ownerGeneration = z.number().int().nonnegative();
const revision = z.string().min(1).max(256);
export const cloudPersonalizationRequestSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('read') }),
  z
    .strictObject({
      op: z.literal('save'),
      ownerGeneration,
      revision,
      userPrompt: z.string().max(CLOUD_USER_PROMPT_MAX_LENGTH),
    }),
  z.strictObject({ op: z.literal('reset'), ownerGeneration, revision }),
]);
export type CloudPersonalizationRequest = z.infer<typeof cloudPersonalizationRequestSchema>;

export const cloudPersonalizationStateSchema = z.discriminatedUnion('status', [
  z
    .strictObject({
      status: z.literal('ready'),
      ownerGeneration,
      revision,
      userPrompt: z.string().max(CLOUD_LEGACY_USER_PROMPT_MAX_LENGTH),
      customized: z.boolean(),
    }),
  z.strictObject({ status: z.enum(['unavailable', 'unreadable']), ownerGeneration }),
]);
export type CloudPersonalizationState = z.infer<typeof cloudPersonalizationStateSchema>;
