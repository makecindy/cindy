import { z } from 'zod';

export const CLOUD_STORAGE_USAGE_CHANNEL = 'cloud:storage-usage:v1';
export const CLOUD_STORAGE_USAGE_CALLS = [
  'cindy-media:storage-stats',
  'database-size-warning:measure',
] as const;

export const cloudStorageUsageRequestSchema = z.strictObject({ op: z.literal('read') });

const bytes = z.number().int().nonnegative().nullable();
export const cloudStorageUsageSchema = z
  .strictObject({
    version: z.literal(1),
    ownerGeneration: z.number().int().nonnegative(),
    disk: z
      .strictObject({
        totalBytes: z.number().int().positive(),
        freeBytes: z.number().int().nonnegative(),
      })
      .nullable(),
    databaseBytes: bytes,
    mediaBytes: bytes,
    legacyImagesBytes: bytes,
    chatAttachmentsBytes: bytes,
  });
export type CloudStorageUsage = z.infer<typeof cloudStorageUsageSchema>;
