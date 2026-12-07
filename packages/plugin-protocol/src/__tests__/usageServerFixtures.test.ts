import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  parsePluginAuthorUsage,
  parsePluginUsageAck,
  parsePluginUsageBucketAck,
  parsePluginUsageCapabilities,
  parsePluginUsageOperationsAck,
  PLUGIN_INSTALL_SOURCES,
  PLUGIN_USAGE_OPERATIONS_FORMAT,
} from "../usage.js";
import {
  parsePluginDownloadStatistics,
  parsePluginUsageStatistics,
  PLUGIN_API_SCHEMA_VERSION,
} from "../delivery.js";

// Copied byte-for-byte from the server's frozen S1 fixture, not reconstructed from client types.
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

// Same bytes as cindy-server docs/fixtures/plugin-usage-v2.json at commit
// 4295b7de86e7b7902e92a17bf6ff85adf7ffbca1 (SHA-256
// 439a6e4db8d4458906f537502782ca219aa115e09085841ea571e0954e14777f).
const v2 = JSON.parse(readFileSync(
  new URL("../../../../docs/fixtures/plugin-usage-v2.json", import.meta.url),
  "utf8",
));
const operations = JSON.parse(readFileSync(
  new URL("./fixtures/plugin-operations-contract-v1.json", import.meta.url), "utf8",
));

it("enables usage features only on a supported capability response", () => {
  expect(parsePluginUsageCapabilities(v2.handshake.supported.body)).toEqual(v2.handshake.supported.body);
  expect(parsePluginUsageCapabilities(v2.handshake.oldServer.body)).toBeUndefined();
  expect(parsePluginUsageCapabilities(v2.handshake.probeUnavailable.body)).toBeUndefined();
});

it("matches the frozen operations enum, capability and acknowledgement from plugin-server", () => {
  expect(PLUGIN_INSTALL_SOURCES).toEqual(operations.installSources);
  expect(PLUGIN_USAGE_OPERATIONS_FORMAT).toBe(operations.operations.request.format);
  const { capabilities, operations: { request, ack } } = operations;
  const { operationsSchemaVersion, failedCountSchemaVersion, ...legacy } = capabilities;
  expect(parsePluginUsageCapabilities(capabilities)).toEqual(capabilities);
  expect(parsePluginUsageCapabilities({ ...capabilities, operationsSchemaVersion: 2 }))
    .toStrictEqual({ ...legacy, failedCountSchemaVersion });
  expect(parsePluginUsageCapabilities({ ...capabilities, failedCountSchemaVersion: 2 }))
    .toStrictEqual({ ...legacy, operationsSchemaVersion });
  expect(parsePluginUsageOperationsAck(ack, request.events)).toEqual(ack);
  expect(() => parsePluginUsageOperationsAck({ ...ack, duplicate: [...ack.duplicate, ack.accepted[0]] }, request.events)).toThrow();
  expect(() => parsePluginUsageOperationsAck({ ...ack, accepted: ["not-in-the-batch"] }, request.events)).toThrow();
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

it.each(["authorized", "partiallyUnavailable"])("parses the %s author device series", (name) => {
  expect(parsePluginAuthorUsage(v2.authorUsage[name].body)).toEqual(v2.authorUsage[name].body);
});

it("rejects small exact counts and averages over hidden days", () => {
  const hiddenAverage = structuredClone(v2.authorUsage.authorized.body);
  hiddenAverage.dailyAverage.byKind["engine-turn"] = { state: "exact", value: "0.3" };
  expect(() => parsePluginAuthorUsage(hiddenAverage)).toThrow();
  const exactSmallCount = structuredClone(v2.authorUsage.authorized.body);
  exactSmallCount.days[0].total.value = "4";
  expect(() => parsePluginAuthorUsage(exactSmallCount)).toThrow();
  expect(() => parsePluginAuthorUsage(v2.authorUsage.notAnAuthor.body)).toThrow();
});
