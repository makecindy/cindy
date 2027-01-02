import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  parsePluginAuthorUsage,
  parsePluginUsageAck,
  parsePluginUsageBucketAck,
  parsePluginUsageCapabilities,
  parsePluginUsageBatchAck,
  parsePluginUsageOperationsAck,
  PLUGIN_INSTALL_SOURCES,
  PLUGIN_USAGE_OPERATIONS_FORMAT,
} from "../usage.js";
import {
  parsePluginDownloadStatistics,
  parsePluginUsageStatistics,
  PLUGIN_API_SCHEMA_VERSION,
} from "../delivery.js";

const fixture = JSON.parse(
  readFileSync(
    new URL("../../../../docs/fixtures/plugin-usage.json", import.meta.url),
    "utf8",
  ),
);
const eventIds = fixture.request.events.map(
  (event: { eventId: string }) => event.eventId,
);

it.each(["accepted", "retry", "conflict"])(
  "parses the server %s acknowledgement",
  (name) => {
    expect(parsePluginUsageAck(fixture[name], eventIds)).toEqual(fixture[name]);
  },
);

it("keeps real zero, missing metrics, and download totals independent without requiring installationCount", () => {
  expect(PLUGIN_API_SCHEMA_VERSION).toBe(fixture.schemaVersion);
  for (const name of ["zero", "independent", "unavailable"]) {
    expect(parsePluginUsageStatistics(fixture[name].usageStatistics)).toEqual(
      fixture[name].usageStatistics,
    );
    expect(
      parsePluginDownloadStatistics(fixture[name].downloadStatistics),
    ).toEqual(fixture[name].downloadStatistics);
    expect(
      parsePluginUsageStatistics(fixture[name].usageStatistics)
        ?.installationCount,
    ).toBeUndefined();
  }
});

it("does not treat a storage error envelope as a committed ACK", () => {
  expect(() => parsePluginUsageAck(fixture.retryableError, eventIds)).toThrow();
});

const v2 = JSON.parse(readFileSync(
  new URL("../../../../docs/fixtures/plugin-usage-v2.json", import.meta.url),
  "utf8",
));
const operations = JSON.parse(readFileSync(
  new URL("./fixtures/plugin-operations-contract-v1.json", import.meta.url), "utf8",
));

it("enables usage features only on a supported capability response", () => {
  expect(parsePluginUsageCapabilities(v2.handshake.supported.body)).toEqual({
    schemaVersion: 1, bucketFormat: "usage-buckets-v2",
  });
  expect(parsePluginUsageCapabilities(v2.handshake.oldServer.body)).toBeUndefined();
  expect(parsePluginUsageCapabilities(v2.handshake.probeUnavailable.body)).toBeUndefined();
});

it("matches the frozen operations enum, capability and acknowledgement from plugin-server", () => {
  expect(PLUGIN_INSTALL_SOURCES).toEqual(operations.installSources);
  expect(PLUGIN_USAGE_OPERATIONS_FORMAT).toBe(operations.operations.request.format);
  const { capabilities, operations: { request, ack } } = operations;
  const { operationsSchemaVersion, failedCountSchemaVersion, batchUsageVersion, ...legacy } = capabilities;
  expect(parsePluginUsageCapabilities(capabilities)).toEqual(capabilities);
  expect(parsePluginUsageCapabilities({ ...capabilities, operationsSchemaVersion: 2 }))
    .toStrictEqual({ ...legacy, failedCountSchemaVersion });
  expect(parsePluginUsageCapabilities({ ...capabilities, failedCountSchemaVersion: 2 }))
    .toStrictEqual({ ...legacy, operationsSchemaVersion, batchUsageVersion });
  expect(parsePluginUsageOperationsAck(ack, request.events)).toEqual(ack);
  expect(() => parsePluginUsageOperationsAck({ ...ack, duplicate: [...ack.duplicate, ack.accepted[0]] }, request.events)).toThrow();
  expect(() => parsePluginUsageOperationsAck({ ...ack, accepted: ["not-in-the-batch"] }, request.events)).toThrow();
});

it.each(["operation", "usage"])("accepts a complete %s batch acknowledgement only for the original IDs", family => {
  const { request, ack } = operations.batch[family];
  expect(parsePluginUsageBatchAck(ack, request)).toEqual(ack);
  expect(() => parsePluginUsageBatchAck({ ...ack, accepted: [] }, request)).toThrow();
  expect(() => parsePluginUsageBatchAck({ ...ack, duplicate: ack.accepted }, request)).toThrow();
  expect(() => parsePluginUsageBatchAck({ ...ack, accepted: ["another-batch"] }, request)).toThrow();
});

it.each(["bucketV1", "bucketV2"])("validates accepted and retried %s buckets against their original format", (name) => {
  const { request, accepted, duplicate } = v2[name];
  expect(parsePluginUsageBucketAck(accepted, request.buckets, request.format)).toEqual({
    accepted: accepted.accepted, duplicate: [], rejected: [],
  });
  expect(parsePluginUsageBucketAck(duplicate, request.buckets, request.format)).toEqual({
    accepted: [], duplicate: duplicate.duplicate, rejected: [],
  });
  const wrongFormat = name === "bucketV1" ? "usage-buckets-v2" : "usage-buckets-v1";
  expect(() => parsePluginUsageBucketAck(accepted, request.buckets, wrongFormat)).toThrow();
  expect(() => parsePluginUsageBucketAck(v2.handshake.v2BatchOnOldReplica.body, request.buckets, request.format)).toThrow();
});

it("keeps an acknowledged v2 conflict separate from an uncommitted batch", () => {
  const { request, rejected } = v2.bucketV2.differentSourceAfterAccept;
  expect(parsePluginUsageBucketAck(rejected, request.buckets, request.format)).toEqual({
    accepted: [], duplicate: [], rejected: rejected.rejected,
  });
  expect(() => parsePluginUsageBucketAck(v2.bucketV2.unavailable.body, request.buckets, request.format)).toThrow();
});

it("isolates invalid author counts and sources while rejecting incompatible reporting windows", () => {
  const data = {
    schemaVersion: 2, timeZone: "UTC", asOf: "2026-12-15T05:00:00.000Z",
    days: Array.from({ length: 14 }, (_, i) => ({
      date: `2026-12-${String(i + 1).padStart(2, "0")}`,
      counts: i === 0 ? null : { installs: 2, updates: 0, uninstalls: 1 },
    })),
  };
  expect(parsePluginAuthorUsage(data)).toEqual(data);
  const reduced = { ...data, metrics: ["installs", "uninstalls"], days: data.days.map(day =>
    ({ ...day, counts: day.counts && { installs: 2, uninstalls: 0, sources: { search: 1 } } })) };
  const parsed = parsePluginAuthorUsage(reduced);
  expect(parsed.metrics).toEqual(["installs", "uninstalls"]);
  expect(parsed.days.at(-1)?.counts).toEqual({ installs: 2, updates: null, uninstalls: 0 });
  expect(parsePluginAuthorUsage({ ...data, metrics: ["updates"] }).days.at(-1)?.counts)
    .toEqual({ installs: null, updates: 0, uninstalls: null });
  const absent = parsePluginAuthorUsage({ ...reduced, metrics: ["installs", "updates"] });
  expect(absent.metrics).toEqual(["installs", "updates"]);
  expect(absent.days.at(-1)?.counts).toEqual({ installs: 2, updates: null, uninstalls: null });
  expect(() => parsePluginAuthorUsage({ ...data, metrics: "updates" })).toThrow();
  const sources = { home: 1, browse: 0, search: 0, chat: 0, share: 1, proactive: 0 };
  const missing = { ...data, days: data.days.map(row => ({ ...row, counts: { installs: null, updates: 1, uninstalls: 0 } })) };
  expect(parsePluginAuthorUsage(missing)).toEqual(missing);
  expect(parsePluginAuthorUsage({ ...missing, days: missing.days.map(row =>
    ({ ...row, counts: { ...row.counts, sources } })) })).toEqual(missing);
  for (const legacySources of [sources, { search: 1 }, { ...sources, home: 3 }, { ...sources, home: -1 }, "invalid"]) {
    const days = data.days.map(row => row.counts ? { ...row, counts: { ...row.counts, sources: legacySources } } : row);
    expect(parsePluginAuthorUsage({ ...data, days })).toEqual(data);
  }
  for (const legacy of Object.values(v2.authorUsage)) {
    expect(() => parsePluginAuthorUsage((legacy as { body: unknown }).body)).toThrow();
  }
  expect(() => parsePluginAuthorUsage({ ...data, days: data.days.slice(1) })).toThrow();
  expect(() => parsePluginAuthorUsage({ ...data, days: [...data.days].reverse() })).toThrow();
  for (const metric of ["installs", "updates", "uninstalls"]) {
    for (const bad of [-1, 1.5, "1", null, undefined, Number.MAX_SAFE_INTEGER + 1]) {
      const days = data.days.map((day, i) => i === 10 ? { ...day, counts: { ...day.counts, [metric]: bad } } : day);
      const parsed = parsePluginAuthorUsage({ ...data, days });
      expect(parsed.days[10].counts).toEqual({ ...data.days[10].counts, [metric]: null });
      expect(parsed.days[9]).toEqual(data.days[9]);
      expect(parsed.days[11]).toEqual(data.days[11]);
    }
  }
  const malformed = data.days.map((day, i) => i === 10 ? { ...day, counts: [] } : day);
  expect(parsePluginAuthorUsage({ ...data, days: malformed }).days[10].counts).toBeNull();
});
