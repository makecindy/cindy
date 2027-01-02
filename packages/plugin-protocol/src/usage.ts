import { isoDate, object, PluginProtocolError } from "./internal/parse.js";

export interface PluginUsageEventInput {
  eventId: string;
  releaseId: string;
  occurredAt: string;
}

export const PLUGIN_USAGE_REJECTION_CODES = [
  "EVENT_ID_CONFLICT",
  "RELEASE_NOT_DELIVERED",
  "OCCURRED_AT_OUT_OF_RANGE",
] as const;

export interface PluginUsageAck {
  accepted: string[];
  duplicate: string[];
  rejected: { eventId: string; code: string }[];
}

export function parsePluginUsageAck(
  value: unknown,
  expectedIds: readonly string[],
): PluginUsageAck {
  const fail = (): never => {
    throw new PluginProtocolError("Invalid plugin usage acknowledgement");
  };
  if (!value || typeof value !== "object" || Array.isArray(value))
    return fail();
  const raw = value as Record<string, unknown>;
  const expected = new Set(expectedIds);
  const seen = new Set<string>();
  const id = (value: unknown): string => {
    if (typeof value !== "string" || !expected.has(value) || seen.has(value))
      return fail();
    seen.add(value);
    return value;
  };
  const ids = (value: unknown): string[] => {
    if (!Array.isArray(value) || value.length > expected.size) return fail();
    return value.map(id);
  };
  const accepted = ids(raw.accepted);
  const duplicate = ids(raw.duplicate);
  if (!Array.isArray(raw.rejected) || raw.rejected.length > expected.size)
    return fail();
  const rejected = raw.rejected.map((value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value))
      return fail();
    const row = value as Record<string, unknown>;
    if (typeof row.code !== "string" || !/^[A-Z_]{1,64}$/.test(row.code))
      return fail();
    return { eventId: id(row.eventId), code: row.code };
  });
  return { accepted, duplicate, rejected };
}

export const PLUGIN_USAGE_BUCKET_FORMAT = "usage-buckets-v1";
export const PLUGIN_USAGE_BUCKET_FORMAT_V2 = "usage-buckets-v2";
export const PLUGIN_USAGE_BUCKET_FORMAT_V3 = "usage-buckets-v3";
export type PluginUsageBucketFormat =
  | typeof PLUGIN_USAGE_BUCKET_FORMAT_V3
  | typeof PLUGIN_USAGE_BUCKET_FORMAT
  | typeof PLUGIN_USAGE_BUCKET_FORMAT_V2;
export const PLUGIN_USAGE_BUCKET_MS = 600_000;
export const PLUGIN_USAGE_BUCKET_MAX_COUNT = 2_147_483_647;
export const PLUGIN_USAGE_BATCH_MAX_ITEMS = 100;
export const PLUGIN_USAGE_BATCH_MAX_BYTES = 65_536;

export interface PluginUsageBucket {
  eventId: string;
  releaseId: string;
  bucketStart: string;
  count: number;
}

export const PLUGIN_USAGE_KINDS = [
  "tool", "execution", "main-view", "panel", "task-view", "card-action", "control-point", "engine-turn",
] as const;
export const PLUGIN_USAGE_SOURCES = ["user", "automatic", "unspecified"] as const;
export type PluginUsageKind = typeof PLUGIN_USAGE_KINDS[number];
export type PluginUsageSource = typeof PLUGIN_USAGE_SOURCES[number];

export interface PluginUsageBucketV2 extends PluginUsageBucket {
  kind: PluginUsageKind;
  source: PluginUsageSource;
  failedCount?: number;
}

export type PluginCallPurpose = "functional" | "unclassified";
export type PluginCallKind = PluginUsageKind | "interaction";

export interface PluginUsageBucketV3 extends PluginUsageBucket {
  kind: PluginCallKind;
  source: PluginUsageSource;
  purpose: PluginCallPurpose;
  projection?: "market" | "legacy";
  failedCount?: number;
}

export interface PluginUsageCapabilities {
  callBucketFormat?: typeof PLUGIN_USAGE_BUCKET_FORMAT_V3;
  schemaVersion: 1;
  bucketFormat?: typeof PLUGIN_USAGE_BUCKET_FORMAT_V2;
  authorUsageSchemaVersion?: 2;
  operationsSchemaVersion?: 1;
  installAttributionSchemaVersion?: 1;
  failedCountSchemaVersion?: 1;
  batchUsageVersion?: 1;
}

export function parsePluginUsageCapabilities(value: unknown): PluginUsageCapabilities | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { schemaVersion, callBucketFormat, bucketFormat, authorUsageSchemaVersion, operationsSchemaVersion,
    installAttributionSchemaVersion, failedCountSchemaVersion, batchUsageVersion } = value as Record<string, unknown>;
  if (schemaVersion !== 1 || (callBucketFormat !== PLUGIN_USAGE_BUCKET_FORMAT_V3 && bucketFormat !== PLUGIN_USAGE_BUCKET_FORMAT_V2 &&
      authorUsageSchemaVersion !== 2 && operationsSchemaVersion !== 1 && failedCountSchemaVersion !== 1)) return undefined;
  return {
    schemaVersion,
    ...(callBucketFormat === PLUGIN_USAGE_BUCKET_FORMAT_V3 ? { callBucketFormat } : {}),
    ...(bucketFormat === PLUGIN_USAGE_BUCKET_FORMAT_V2 ? { bucketFormat } : {}),
    ...(authorUsageSchemaVersion === 2 ? { authorUsageSchemaVersion } : {}),
    ...(operationsSchemaVersion === 1 ? { operationsSchemaVersion } : {}),
    ...(operationsSchemaVersion === 1 && installAttributionSchemaVersion === 1 ? { installAttributionSchemaVersion } : {}),
    ...(failedCountSchemaVersion === 1 ? { failedCountSchemaVersion } : {}),
    ...(batchUsageVersion === 1 && operationsSchemaVersion === 1 && bucketFormat === PLUGIN_USAGE_BUCKET_FORMAT_V2 ? { batchUsageVersion } : {}),
  };
}

export const PLUGIN_USAGE_OPERATIONS_FORMAT = "usage-operations-v1";
export const PLUGIN_INSTALL_SOURCES = [
  "market_home_recommendation", "market_list", "market_search", "market_detail_related",
  "task_scene_recommendation", "composer_plugin_suggestion", "composer_skill_setup",
  "official_model_setup", "gemini_subscription_setup", "computer_use_guide", "live_screen_guide",
  "schedule_recovery_guide", "retired_feature_replacement", "market_share", "agent_recommendation",
  "remote_management", "migration_restore", "default_install", "organization_assignment",
  "update", "reinstall", "source_replacement", "market_detail", "unknown",
] as const;
export type PluginInstallSource = typeof PLUGIN_INSTALL_SOURCES[number];
export const PLUGIN_AGENT_SOURCES = ['user_specified', 'user_discovery', 'agent_proactive', 'unknown'] as const;
export type PluginAgentSource = typeof PLUGIN_AGENT_SOURCES[number];

const legacyOnlyInstallSources = ['remote_management', 'default_install', 'organization_assignment',
  'update', 'reinstall', 'source_replacement'] as const;
type LegacyOnlyInstallSource = typeof legacyOnlyInstallSources[number];
export const PLUGIN_INSTALL_CHANNELS = [
  ...PLUGIN_INSTALL_SOURCES.filter((source): source is Exclude<PluginInstallSource, LegacyOnlyInstallSource> =>
    !(legacyOnlyInstallSources as readonly PluginInstallSource[]).includes(source)),
  'system_assignment', 'system_update',
] as const;
export type PluginInstallChannel = typeof PLUGIN_INSTALL_CHANNELS[number];
export const PLUGIN_INSTALL_BEHAVIORS = ['unknown', 'new_install', 'reinstall', 'update', 'source_replacement'] as const;
export const PLUGIN_INSTALL_INITIATORS = ['unknown', 'desktop', 'mobile', 'system'] as const;
export type PluginInstallBehavior = typeof PLUGIN_INSTALL_BEHAVIORS[number];
export type PluginInstallInitiator = typeof PLUGIN_INSTALL_INITIATORS[number];
export type PluginInstallAttribution = {
  channel: PluginInstallChannel;
  behavior: PluginInstallBehavior;
  initiator: PluginInstallInitiator;
  agentSource?: PluginAgentSource;
};

export function legacyPluginInstallSource({ channel, behavior }: PluginInstallAttribution): PluginInstallSource {
  if (behavior === 'reinstall' || behavior === 'update' || behavior === 'source_replacement') return behavior;
  switch (channel) {
    case 'system_assignment': return 'default_install';
    case 'system_update': return 'update';
    default: return channel;
  }
}
export const PLUGIN_USAGE_OPERATION_KINDS = ["install", "uninstall", "disable", "enabled"] as const;

export type PluginUsageOperationFact =
  | { kind: "install"; installSource: PluginInstallSource; installAttribution?: never }
  | { kind: "install"; installAttribution: PluginInstallAttribution; installSource?: never }
  | { kind: Exclude<typeof PLUGIN_USAGE_OPERATION_KINDS[number], "install">; installSource?: never; installAttribution?: never };
export type PluginUsageOperationInput = { eventId: string; pluginId: string; releaseId: string; day: string } &
  PluginUsageOperationFact;
export const PLUGIN_USAGE_OPERATION_REJECTION_CODES = [
  "INVALID_EVENT", "EVENT_ID_CONFLICT", "PLUGIN_NOT_VISIBLE", "RELEASE_NOT_DELIVERED", "OCCURRED_AT_OUT_OF_RANGE",
] as const;
export interface PluginUsageOperationsAck extends Omit<PluginUsageAck, "rejected"> {
  format: typeof PLUGIN_USAGE_OPERATIONS_FORMAT;
  rejected: { eventId: string; code: typeof PLUGIN_USAGE_OPERATION_REJECTION_CODES[number] }[];
}

export function parsePluginUsageOperationsAck(
  value: unknown, events: readonly { eventId: string }[],
): PluginUsageOperationsAck {
  const raw = object(value, "operationsAck");
  if (raw.format !== PLUGIN_USAGE_OPERATIONS_FORMAT)
    throw new PluginProtocolError("Invalid plugin usage operations format");
  const ack = parsePluginUsageAck(raw, events.map(event => event.eventId));
  const rejected = ack.rejected.map(row => {
    const code = PLUGIN_USAGE_OPERATION_REJECTION_CODES.find(code => code === row.code);
    if (!code) throw new PluginProtocolError("Invalid plugin usage operation rejection");
    return { ...row, code };
  });
  return { format: PLUGIN_USAGE_OPERATIONS_FORMAT, ...ack, rejected };
}

export const PLUGIN_USAGE_BATCH_FORMAT = "usage-batch-v1";
export const PLUGIN_USAGE_MAX_AGE_MS = 30 * 60 * 1000;
export type PluginUsageBatchFamily = "operation" | "usage";
export type PluginUsageBatchOperation = { eventId: string; pluginId: string; releaseId: string; occurredAt: string } &
  PluginUsageOperationFact;
export type PluginUsageBatchItem = PluginUsageBucketV2 & { pluginId: string; firstAt: string };
export type PluginUsageBatch = { format: typeof PLUGIN_USAGE_BATCH_FORMAT } & (
  { family: "operation"; items: PluginUsageBatchOperation[] } | { family: "usage"; items: PluginUsageBatchItem[] }
);
export interface PluginUsageBatchAck extends Omit<PluginUsageOperationsAck, "format"> {
  format: typeof PLUGIN_USAGE_BATCH_FORMAT;
  family: PluginUsageBatchFamily;
}

export function parsePluginUsageBatchAck(value: unknown, batch: PluginUsageBatch): PluginUsageBatchAck {
  const raw = object(value, "batchAck");
  if (raw.format !== PLUGIN_USAGE_BATCH_FORMAT || raw.family !== batch.family ||
      Object.keys(raw).some(key => !["format", "family", "accepted", "duplicate", "rejected"].includes(key))) {
    throw new PluginProtocolError("Invalid plugin usage batch format");
  }
  const events = batch.items;
  const { accepted, duplicate, rejected } = parsePluginUsageOperationsAck(
    { ...raw, format: PLUGIN_USAGE_OPERATIONS_FORMAT }, events,
  );
  if (accepted.length + duplicate.length + rejected.length !== new Set(events.map(event => event.eventId)).size ||
      (raw.rejected as Record<string, unknown>[]).some(row => Object.keys(row).length !== 2)) {
    throw new PluginProtocolError("Incomplete plugin usage batch acknowledgement");
  }
  return { format: PLUGIN_USAGE_BATCH_FORMAT, family: batch.family, accepted, duplicate, rejected };
}

export interface PluginUsageBucketAck {
  accepted: { eventId: string; count: number }[];
  duplicate: { eventId: string; count: number }[];
  rejected: PluginUsageAck["rejected"];
}

export function parsePluginUsageBucketAck(
  value: unknown,
  buckets: readonly PluginUsageBucket[],
  format: PluginUsageBucketFormat = PLUGIN_USAGE_BUCKET_FORMAT,
): PluginUsageBucketAck {
  const fail = (): never => { throw new PluginProtocolError("Invalid plugin usage bucket acknowledgement"); };
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail();
  const raw = value as Record<string, unknown>;
  if (raw.format !== format) return fail();
  const expected = new Map(buckets.map(bucket => [bucket.eventId, bucket.count]));
  const readCounts = (value: unknown): { eventId: string; count: number }[] => {
    if (!Array.isArray(value) || value.length > expected.size) return fail();
    return value.map(item => {
      if (!item || typeof item.eventId !== "string" || !expected.has(item.eventId) ||
          !Number.isSafeInteger(item.count) || item.count !== expected.get(item.eventId)) return fail();
      return { eventId: item.eventId, count: item.count };
    });
  };
  const accepted = readCounts(raw.accepted);
  const duplicate = readCounts(raw.duplicate);
  const { rejected } = parsePluginUsageAck({
    accepted: accepted.map(item => item.eventId),
    duplicate: duplicate.map(item => item.eventId),
    rejected: raw.rejected,
  }, [...expected.keys()]);
  return { accepted, duplicate, rejected };
}

export const PLUGIN_AUTHOR_METRICS = ["installs", "updates", "uninstalls"] as const;
export type PluginAuthorMetric = typeof PLUGIN_AUTHOR_METRICS[number];

export interface PluginAuthorUsage {
  schemaVersion: 2;
  timeZone: "UTC";
  asOf: string;
  metrics?: PluginAuthorMetric[];
  days: { date: string; counts: Record<PluginAuthorMetric, number | null> | null }[];
}

function isCountMap(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function operationCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function parsePluginAuthorUsage(value: unknown): PluginAuthorUsage {
  const raw = object(value, "authorUsage");
  if (raw.schemaVersion !== 2 || raw.timeZone !== "UTC" || !Array.isArray(raw.days) || raw.days.length !== 14)
    throw new PluginProtocolError("Invalid author usage response");
  const fields = raw.metrics;
  if (fields !== undefined && !Array.isArray(fields)) throw new PluginProtocolError("Invalid author metrics");
  const metrics = PLUGIN_AUTHOR_METRICS.filter(key => fields === undefined || fields.includes(key));
  const asOf = isoDate(raw.asOf, "authorUsage.asOf");
  const today = Date.parse(asOf.slice(0, 10));
  const days = raw.days.map((value, index) => {
    const row = object(value, "authorUsage.day");
    const date = new Date(today - (14 - index) * 86_400_000).toISOString().slice(0, 10);
    if (row.date !== date) throw new PluginProtocolError("Invalid author usage daily window");
    const counts = row.counts;
    if (!isCountMap(counts)) return { date, counts: null };
    return { date, counts: {
      installs: metrics.includes("installs") ? operationCount(counts.installs) : null,
      updates: metrics.includes("updates") ? operationCount(counts.updates) : null,
      uninstalls: metrics.includes("uninstalls") ? operationCount(counts.uninstalls) : null,
    } };
  });
  return { schemaVersion: 2, timeZone: "UTC", asOf, days, ...(raw.metrics !== undefined ? { metrics } : {}) };
}
