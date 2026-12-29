import { z } from 'zod';
import type { ModelGroupsConfig } from './modelGroups.js';

export const CLOUD_MODEL_GROUPS_CHANNEL = 'cloud:model-groups:v1';
export const CLOUD_MODEL_GROUPS_MAX_BYTES = 512 * 1024;
export const CLOUD_MODEL_GROUPS_OPS = ['read', 'save'] as const;
export type CloudModelGroupsOp = (typeof CLOUD_MODEL_GROUPS_OPS)[number];

const ownerGeneration = z.number().int().nonnegative();
const revision = z.string().min(1).max(256);

export const cloudModelGroupsRequestSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('read') }),
  z.strictObject({
    op: z.literal('save'),
    ownerGeneration,
    revision,
    update: z.record(z.string(), z.unknown()),
  }),
]);
export type CloudModelGroupsRequest = z.infer<typeof cloudModelGroupsRequestSchema>;

export type CloudModelGroupsState =
  | {
      status: 'ready';
      ownerGeneration: number;
      revision: string;
      config: ModelGroupsConfig;
      supportedOps: CloudModelGroupsOp[];
    }
  | { status: 'unreadable'; ownerGeneration: number; supportedOps: CloudModelGroupsOp[] };

export function parseCloudModelGroupsState(raw: unknown): CloudModelGroupsState | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const generation = value.ownerGeneration;
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0) return null;
  const supportedOps = Array.isArray(value.supportedOps)
    ? CLOUD_MODEL_GROUPS_OPS.filter((op) => (value.supportedOps as unknown[]).includes(op))
    : [];
  if (value.status === 'unreadable') return { status: 'unreadable', ownerGeneration: generation, supportedOps };
  if (value.status !== 'ready' || typeof value.revision !== 'string' || !value.revision) return null;
  const config = value.config;
  if (!config || typeof config !== 'object' || !Array.isArray((config as { routes?: unknown }).routes)) return null;
  return {
    status: 'ready',
    ownerGeneration: generation,
    revision: value.revision,
    config: config as ModelGroupsConfig,
    supportedOps,
  };
}
