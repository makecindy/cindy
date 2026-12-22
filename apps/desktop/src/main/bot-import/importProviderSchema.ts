import { z } from 'zod';

const sourceIndex = z.number().int().nonnegative();
export const companionImportEntryRangeSchema = z.array(sourceIndex).length(2);

export const companionImportToolArgs = {
  operation: z.enum(['sources', 'preview', 'start', 'status']), sourceId: z.string().optional(),
  selection: z.object({ previewId: z.string(), requestId: z.string(), name: z.string(), avatarImageBase64: z.string().min(1).max(2_000_000).optional(), entryIds: z.array(z.string()), takeover: z.boolean(), deferSetup: z.boolean().default(true), entryRanges: z.array(companionImportEntryRangeSchema).optional() }).optional(),
  requestId: z.string().optional(),
};
