// Generated.
export const collectionReportPolicy = {
  "meaning": "Report expectations only; historical raw wire semantics and execution outcomes are unchanged. Group and applicable-instance counts are separate.",
  "newGroupCount": 5,
  "previous": "collection-v1-legacy-required-66",
  "version": "metric-policy-v2-20261201"
};
export const collectionFieldDefinitions = [
  {
    "aliases": [],
    "applicableWhen": "Explicit measurement status/missingReason identifies platform or trigger availability.",
    "capability": "D01",
    "eventRequired": false,
    "name": "externalBytes",
    "pointIds": [
      "control.memory"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "Explicit measurement status/missingReason identifies platform or trigger availability.",
    "capability": "D01",
    "eventRequired": false,
    "name": "rssBytes",
    "pointIds": [
      "control.memory"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D15",
    "eventRequired": false,
    "name": "cpuSystemUs",
    "pointIds": [
      "desktop-collector.heartbeat"
    ],
    "required": false,
    "sourceCapabilities": [
      "D15"
    ],
    "unit": "us"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D15",
    "eventRequired": false,
    "name": "cpuUserUs",
    "pointIds": [
      "desktop-collector.heartbeat"
    ],
    "required": false,
    "sourceCapabilities": [
      "D15"
    ],
    "unit": "us"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "dropped",
        "pointId": "desktop-collector.heartbeat"
      },
      {
        "field": "dropped",
        "pointId": "desktop-collector.queue"
      },
      {
        "field": "dropped",
        "pointId": "desktop-collector.stop"
      },
      {
        "field": "dropped",
        "pointId": "platform.mobile.drop"
      }
    ],
    "capability": "D15",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "dropped",
    "pointIds": [
      "desktop-collector.heartbeat",
      "desktop-collector.queue",
      "desktop-collector.stop",
      "platform.mobile.drop"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D15"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D15",
    "eventRequired": false,
    "name": "evictedBytes",
    "pointIds": [
      "desktop-collector.heartbeat",
      "desktop-collector.stop"
    ],
    "required": false,
    "sourceCapabilities": [
      "D15"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D15",
    "eventRequired": false,
    "name": "lastSyncMs",
    "pointIds": [
      "desktop-collector.heartbeat"
    ],
    "required": false,
    "sourceCapabilities": [
      "D15"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D15",
    "eventRequired": false,
    "name": "lastWriteMs",
    "pointIds": [
      "desktop-collector.heartbeat"
    ],
    "required": false,
    "sourceCapabilities": [
      "D15"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D15",
    "eventRequired": false,
    "name": "mainSilenceMs",
    "pointIds": [
      "desktop-collector.heartbeat"
    ],
    "required": false,
    "sourceCapabilities": [
      "D15"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D15",
    "eventRequired": false,
    "name": "parentDropped",
    "pointIds": [
      "desktop-collector.heartbeat",
      "desktop-collector.stop"
    ],
    "required": false,
    "sourceCapabilities": [
      "D15"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D15",
    "eventRequired": false,
    "name": "parentInvalid",
    "pointIds": [
      "desktop-collector.heartbeat",
      "desktop-collector.stop"
    ],
    "required": false,
    "sourceCapabilities": [
      "D15"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D15",
    "eventRequired": false,
    "name": "parentPending",
    "pointIds": [
      "desktop-collector.heartbeat"
    ],
    "required": false,
    "sourceCapabilities": [
      "D15"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D15",
    "eventRequired": false,
    "name": "rssBytes",
    "pointIds": [
      "desktop-collector.heartbeat"
    ],
    "required": false,
    "sourceCapabilities": [
      "D15"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "not-emitted-by-pre-SDK-recorder",
    "capability": "D15",
    "eventRequired": false,
    "name": "sdkDisabled",
    "pointIds": [
      "desktop-collector.heartbeat"
    ],
    "required": false,
    "sourceCapabilities": [
      "D15"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "not-emitted-by-pre-SDK-recorder",
    "capability": "D15",
    "eventRequired": false,
    "name": "sdkInvalid",
    "pointIds": [
      "desktop-collector.heartbeat"
    ],
    "required": false,
    "sourceCapabilities": [
      "D15"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "not-emitted-by-pre-SDK-recorder",
    "capability": "D15",
    "eventRequired": false,
    "name": "sdkUnknown",
    "pointIds": [
      "desktop-collector.heartbeat"
    ],
    "required": false,
    "sourceCapabilities": [
      "D15"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D15",
    "eventRequired": false,
    "name": "writes",
    "pointIds": [
      "desktop-collector.heartbeat",
      "desktop-collector.stop"
    ],
    "required": false,
    "sourceCapabilities": [
      "D15"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D15",
    "eventRequired": false,
    "name": "writtenBytes",
    "pointIds": [
      "desktop-collector.heartbeat",
      "desktop-collector.stop"
    ],
    "required": false,
    "sourceCapabilities": [
      "D15"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "first-heartbeat-or-clock-error",
    "capability": "D15",
    "eventRequired": false,
    "name": "actualInterval",
    "pointIds": [
      "desktop-collector.heartbeat"
    ],
    "required": false,
    "sourceCapabilities": [
      "D15"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D15",
    "eventRequired": false,
    "name": "invalid",
    "pointIds": [
      "desktop-collector.queue"
    ],
    "required": false,
    "sourceCapabilities": [
      "D15"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D15",
    "eventRequired": false,
    "name": "pending",
    "pointIds": [
      "desktop-collector.queue"
    ],
    "required": false,
    "sourceCapabilities": [
      "D15"
    ],
    "unit": "count"
  },
  {
    "aliases": [
      "batchCount"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D05",
    "eventRequired": false,
    "name": "batchCount",
    "pointIds": [
      "desktop-db.delivery",
      "desktop-db.render-proxy",
      "desktop-db.result-accepted"
    ],
    "required": false,
    "sourceCapabilities": [
      "D05"
    ],
    "unit": "count"
  },
  {
    "aliases": [
      "count"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D05",
    "eventRequired": false,
    "name": "count",
    "pointIds": [
      "desktop-db.delivery",
      "desktop-db.render-proxy",
      "desktop-db.result-accepted"
    ],
    "required": false,
    "sourceCapabilities": [
      "D05"
    ],
    "unit": "count"
  },
  {
    "aliases": [
      "durationMs"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D05",
    "eventRequired": false,
    "name": "durationMs",
    "pointIds": [
      "desktop-db.delivery",
      "desktop-db.render-proxy",
      "desktop-db.result-accepted"
    ],
    "required": false,
    "sourceCapabilities": [
      "D05"
    ],
    "unit": "ms"
  },
  {
    "aliases": [
      "latestAgeMs"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D05",
    "eventRequired": false,
    "name": "latestAgeMs",
    "pointIds": [
      "desktop-db.delivery",
      "desktop-db.render-proxy",
      "desktop-db.result-accepted"
    ],
    "required": false,
    "sourceCapabilities": [
      "D05"
    ],
    "unit": "ms"
  },
  {
    "aliases": [
      "limit"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D05",
    "eventRequired": false,
    "name": "limit",
    "pointIds": [
      "desktop-db.delivery",
      "desktop-db.render-proxy",
      "desktop-db.result-accepted"
    ],
    "required": false,
    "sourceCapabilities": [
      "D05"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [
      "rangeEnd"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D05",
    "eventRequired": false,
    "name": "rangeEnd",
    "pointIds": [
      "desktop-db.delivery",
      "desktop-db.render-proxy",
      "desktop-db.result-accepted"
    ],
    "required": false,
    "sourceCapabilities": [
      "D05"
    ],
    "unit": "count"
  },
  {
    "aliases": [
      "rangeStart"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D05",
    "eventRequired": false,
    "name": "rangeStart",
    "pointIds": [
      "desktop-db.delivery",
      "desktop-db.render-proxy",
      "desktop-db.result-accepted"
    ],
    "required": false,
    "sourceCapabilities": [
      "D05"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D05",
    "eventRequired": false,
    "name": "render",
    "pointIds": [
      "desktop-db.delivery"
    ],
    "required": false,
    "sourceCapabilities": [
      "D05"
    ],
    "unit": "ms"
  },
  {
    "aliases": [
      "size"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D05",
    "eventRequired": false,
    "name": "size",
    "pointIds": [
      "desktop-db.delivery",
      "desktop-db.render-proxy",
      "desktop-db.result-accepted"
    ],
    "required": false,
    "sourceCapabilities": [
      "D05"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [
      "version"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D05",
    "eventRequired": false,
    "name": "version",
    "pointIds": [
      "desktop-db.delivery",
      "desktop-db.render-proxy",
      "desktop-db.result-accepted"
    ],
    "required": false,
    "sourceCapabilities": [
      "D05"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D05",
    "eventRequired": false,
    "name": "structuredCloneAndEnqueue",
    "pointIds": [
      "desktop-db.encode"
    ],
    "required": false,
    "sourceCapabilities": [
      "D05"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D05",
    "eventRequired": false,
    "name": "postMessageSyncMs",
    "pointIds": [
      "desktop-db.encode"
    ],
    "required": false,
    "sourceCapabilities": [
      "D05"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D05",
    "eventRequired": false,
    "name": "executionAndQueue",
    "pointIds": [
      "desktop-db.logical.complete"
    ],
    "required": false,
    "sourceCapabilities": [
      "D05"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "bytes",
        "pointId": "desktop-db.settled"
      }
    ],
    "capability": "D05",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "bytes",
    "pointIds": [
      "desktop-db.settled"
    ],
    "policyReason": "node-messageport-native-wire-bytes-not-exposed",
    "policyStatus": "optional-deferred",
    "replacementRefs": [],
    "reportExpectation": true,
    "required": false,
    "sourceCapabilities": [
      "D05"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "rows",
        "pointId": "desktop-db.settled"
      }
    ],
    "capability": "D05",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "rows",
    "pointIds": [
      "desktop-db.settled"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D05"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D05",
    "eventRequired": false,
    "name": "scannedRows",
    "pointIds": [
      "desktop-db.settled"
    ],
    "required": false,
    "sourceCapabilities": [
      "D05"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D05",
    "eventRequired": false,
    "name": "total",
    "pointIds": [
      "desktop-db.settled"
    ],
    "required": false,
    "sourceCapabilities": [
      "D05"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "delivery",
        "pointId": "desktop-db.stages"
      }
    ],
    "capability": "D05",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "delivery",
    "pointIds": [
      "desktop-db.stages"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D05"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "encode",
        "pointId": "desktop-db.stages"
      }
    ],
    "capability": "D05",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "encode",
    "pointIds": [
      "desktop-db.stages"
    ],
    "policyReason": "postmessage-call-is-not-pure-native-encoder",
    "policyStatus": "deprecated-replaced",
    "replacementRefs": [
      "D05:postMessageRequestSyncMs",
      "D05:postMessageResponseSyncMs"
    ],
    "reportExpectation": true,
    "required": false,
    "sourceCapabilities": [
      "D05"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "queue",
        "pointId": "desktop-db.stages"
      }
    ],
    "capability": "D05",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "queue",
    "pointIds": [
      "desktop-db.stages"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D05"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D05",
    "eventRequired": false,
    "name": "workerExecution",
    "pointIds": [
      "desktop-db.stages"
    ],
    "required": false,
    "sourceCapabilities": [
      "D05"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "same-process-monotonic-dispatch-to-worker-entry-unavailable",
    "capability": "D05",
    "eventRequired": false,
    "name": "workerWait",
    "pointIds": [
      "desktop-db.stages"
    ],
    "required": false,
    "sourceCapabilities": [
      "D05"
    ],
    "unit": "ms"
  },
  {
    "aliases": [
      "batchCount"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D03",
    "eventRequired": false,
    "name": "batchCount",
    "pointIds": [
      "desktop-input.handler",
      "desktop-input.raf-proxy",
      "desktop-renderer.heartbeat"
    ],
    "required": false,
    "sourceCapabilities": [
      "D03"
    ],
    "unit": "count"
  },
  {
    "aliases": [
      "count"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D03",
    "eventRequired": false,
    "name": "count",
    "pointIds": [
      "desktop-input.handler",
      "desktop-input.raf-proxy",
      "desktop-renderer.heartbeat"
    ],
    "required": false,
    "sourceCapabilities": [
      "D03"
    ],
    "unit": "count"
  },
  {
    "aliases": [
      "durationMs"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D03",
    "eventRequired": false,
    "name": "durationMs",
    "pointIds": [
      "desktop-input.handler",
      "desktop-input.raf-proxy",
      "desktop-renderer.heartbeat"
    ],
    "required": false,
    "sourceCapabilities": [
      "D03"
    ],
    "unit": "ms"
  },
  {
    "aliases": [
      "latestAgeMs"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D03",
    "eventRequired": false,
    "name": "latestAgeMs",
    "pointIds": [
      "desktop-input.handler",
      "desktop-input.raf-proxy",
      "desktop-renderer.heartbeat"
    ],
    "required": false,
    "sourceCapabilities": [
      "D03"
    ],
    "unit": "ms"
  },
  {
    "aliases": [
      "limit"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D03",
    "eventRequired": false,
    "name": "limit",
    "pointIds": [
      "desktop-input.handler",
      "desktop-input.raf-proxy",
      "desktop-renderer.heartbeat"
    ],
    "required": false,
    "sourceCapabilities": [
      "D03"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [
      "rangeEnd"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D03",
    "eventRequired": false,
    "name": "rangeEnd",
    "pointIds": [
      "desktop-input.handler",
      "desktop-input.raf-proxy",
      "desktop-renderer.heartbeat"
    ],
    "required": false,
    "sourceCapabilities": [
      "D03"
    ],
    "unit": "count"
  },
  {
    "aliases": [
      "rangeStart"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D03",
    "eventRequired": false,
    "name": "rangeStart",
    "pointIds": [
      "desktop-input.handler",
      "desktop-input.raf-proxy",
      "desktop-renderer.heartbeat"
    ],
    "required": false,
    "sourceCapabilities": [
      "D03"
    ],
    "unit": "count"
  },
  {
    "aliases": [
      "size"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D03",
    "eventRequired": false,
    "name": "size",
    "pointIds": [
      "desktop-input.handler",
      "desktop-input.raf-proxy",
      "desktop-renderer.heartbeat"
    ],
    "required": false,
    "sourceCapabilities": [
      "D03"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [
      "version"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D03",
    "eventRequired": false,
    "name": "version",
    "pointIds": [
      "desktop-input.handler",
      "desktop-input.raf-proxy",
      "desktop-renderer.heartbeat"
    ],
    "required": false,
    "sourceCapabilities": [
      "D03"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "delay",
        "pointId": "desktop-main.event-loop"
      }
    ],
    "capability": "D03",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "delay",
    "pointIds": [
      "desktop-main.event-loop"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D03"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "pause",
        "pointId": "desktop-main.gc"
      }
    ],
    "capability": "D03",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "pause",
    "pointIds": [
      "desktop-main.gc"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D03"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "platform-not-supported/os-version-not-supported/service-not-initialized/menubar-disabled/helper-not-ready/native-receipt-not-observed/use-native-setters-receipts",
    "capability": "D04",
    "eventRequired": false,
    "name": "setters",
    "pointIds": [
      "desktop-menubar.capability",
      "desktop-menubar.native-setters"
    ],
    "required": false,
    "sourceCapabilities": [
      "D04"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D04",
    "eventRequired": false,
    "name": "updates",
    "pointIds": [
      "desktop-menubar.native-setters"
    ],
    "required": false,
    "sourceCapabilities": [
      "D04"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D04",
    "eventRequired": false,
    "name": "publications",
    "pointIds": [
      "desktop-menubar.publish"
    ],
    "required": false,
    "sourceCapabilities": [
      "D04"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D04",
    "eventRequired": false,
    "name": "writes",
    "pointIds": [
      "desktop-menubar.write"
    ],
    "required": false,
    "sourceCapabilities": [
      "D04"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D11",
    "eventRequired": false,
    "name": "bodyBytes",
    "pointIds": [
      "desktop-proxy.stream.end"
    ],
    "required": false,
    "sourceCapabilities": [
      "D11"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D11",
    "eventRequired": false,
    "name": "elapsed",
    "pointIds": [
      "desktop-proxy.stream.end",
      "desktop-proxy.stream.first-body"
    ],
    "required": false,
    "sourceCapabilities": [
      "D11"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D11",
    "eventRequired": false,
    "name": "status",
    "pointIds": [
      "desktop-proxy.stream.headers"
    ],
    "required": false,
    "sourceCapabilities": [
      "D11"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D11",
    "eventRequired": false,
    "name": "requestBytes",
    "pointIds": [
      "desktop-proxy.stream.start"
    ],
    "required": false,
    "sourceCapabilities": [
      "D11"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D04",
    "eventRequired": false,
    "name": "listeners",
    "pointIds": [
      "desktop-quota.publish"
    ],
    "required": false,
    "sourceCapabilities": [
      "D04"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D04",
    "eventRequired": false,
    "name": "version",
    "pointIds": [
      "desktop-quota.publish"
    ],
    "required": false,
    "sourceCapabilities": [
      "D04"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D04",
    "eventRequired": false,
    "name": "requests",
    "pointIds": [
      "desktop-quota.refresh-request"
    ],
    "required": false,
    "sourceCapabilities": [
      "D04"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D02",
    "eventRequired": false,
    "name": "exitCode",
    "pointIds": [
      "desktop-renderer.exit"
    ],
    "required": false,
    "sourceCapabilities": [
      "D02"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "explicit-measurement-reason-at-this-boundary",
    "capability": "D01",
    "eventRequired": false,
    "name": "embedderHeapUsedSize",
    "pointIds": [
      "desktop-renderer.heap-probe"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "explicit-measurement-reason-at-this-boundary",
    "capability": "D01",
    "eventRequired": false,
    "name": "probeWall",
    "pointIds": [
      "desktop-renderer.heap-probe"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "explicit-measurement-reason-at-this-boundary",
    "capability": "D01",
    "eventRequired": false,
    "name": "deadline",
    "pointIds": [
      "desktop-renderer.heap-probe"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "Memory diagnostics in SDK versions that declare this point; absent old captures remain unmeasured",
    "bindings": [
      {
        "field": "usedSize",
        "pointId": "desktop-renderer.heap-probe"
      }
    ],
    "capability": "D01",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "explicitBindings": [
      {
        "field": "usedSize",
        "pointId": "desktop-renderer.heap-probe"
      }
    ],
    "name": "usedSize",
    "pointIds": [
      "desktop-renderer.heap-probe"
    ],
    "reportExpectation": true,
    "required": false,
    "scope": "Opt-in target renderer isolate; independent optional CDP counters; overlapping categories",
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "Memory diagnostics in SDK versions that declare this point; absent old captures remain unmeasured",
    "bindings": [
      {
        "field": "totalSize",
        "pointId": "desktop-renderer.heap-probe"
      }
    ],
    "capability": "D01",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "explicitBindings": [
      {
        "field": "totalSize",
        "pointId": "desktop-renderer.heap-probe"
      }
    ],
    "name": "totalSize",
    "pointIds": [
      "desktop-renderer.heap-probe"
    ],
    "reportExpectation": true,
    "required": false,
    "scope": "Opt-in target renderer isolate; independent optional CDP counters; overlapping categories",
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "Memory diagnostics in SDK versions that declare this point; absent old captures remain unmeasured",
    "bindings": [
      {
        "field": "backingStorageSize",
        "pointId": "desktop-renderer.heap-probe"
      }
    ],
    "capability": "D01",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "explicitBindings": [
      {
        "field": "backingStorageSize",
        "pointId": "desktop-renderer.heap-probe"
      }
    ],
    "name": "backingStorageSize",
    "pointIds": [
      "desktop-renderer.heap-probe"
    ],
    "reportExpectation": true,
    "required": false,
    "scope": "Opt-in target renderer isolate; independent optional CDP counters; overlapping categories",
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "Memory diagnostics in SDK versions that declare this point; absent old captures remain unmeasured",
    "bindings": [
      {
        "field": "cachedSessions",
        "pointId": "desktop-renderer.message-cache"
      }
    ],
    "capability": "D01",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "explicitBindings": [
      {
        "field": "cachedSessions",
        "pointId": "desktop-renderer.message-cache"
      }
    ],
    "name": "cachedSessions",
    "pointIds": [
      "desktop-renderer.message-cache"
    ],
    "reportExpectation": true,
    "required": false,
    "scope": "Message-store reference inventory; characters are UTF-16 estimator units, not bytes",
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Memory diagnostics in SDK versions that declare this point; absent old captures remain unmeasured",
    "bindings": [
      {
        "field": "cachedMessages",
        "pointId": "desktop-renderer.message-cache"
      }
    ],
    "capability": "D01",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "explicitBindings": [
      {
        "field": "cachedMessages",
        "pointId": "desktop-renderer.message-cache"
      }
    ],
    "name": "cachedMessages",
    "pointIds": [
      "desktop-renderer.message-cache"
    ],
    "reportExpectation": true,
    "required": false,
    "scope": "Message-store reference inventory; characters are UTF-16 estimator units, not bytes",
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Memory diagnostics in SDK versions that declare this point; absent old captures remain unmeasured",
    "bindings": [
      {
        "field": "cachedCharacters",
        "pointId": "desktop-renderer.message-cache"
      }
    ],
    "capability": "D01",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "explicitBindings": [
      {
        "field": "cachedCharacters",
        "pointId": "desktop-renderer.message-cache"
      }
    ],
    "name": "cachedCharacters",
    "pointIds": [
      "desktop-renderer.message-cache"
    ],
    "reportExpectation": true,
    "required": false,
    "scope": "Message-store reference inventory; characters are UTF-16 estimator units, not bytes",
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Memory diagnostics in SDK versions that declare this point; absent old captures remain unmeasured",
    "bindings": [
      {
        "field": "evictableSessions",
        "pointId": "desktop-renderer.message-cache"
      }
    ],
    "capability": "D01",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "explicitBindings": [
      {
        "field": "evictableSessions",
        "pointId": "desktop-renderer.message-cache"
      }
    ],
    "name": "evictableSessions",
    "pointIds": [
      "desktop-renderer.message-cache"
    ],
    "reportExpectation": true,
    "required": false,
    "scope": "Message-store reference inventory; characters are UTF-16 estimator units, not bytes",
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Memory diagnostics in SDK versions that declare this point; absent old captures remain unmeasured",
    "bindings": [
      {
        "field": "evictableCharacters",
        "pointId": "desktop-renderer.message-cache"
      }
    ],
    "capability": "D01",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "explicitBindings": [
      {
        "field": "evictableCharacters",
        "pointId": "desktop-renderer.message-cache"
      }
    ],
    "name": "evictableCharacters",
    "pointIds": [
      "desktop-renderer.message-cache"
    ],
    "reportExpectation": true,
    "required": false,
    "scope": "Message-store reference inventory; characters are UTF-16 estimator units, not bytes",
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Memory diagnostics in SDK versions that declare this point; absent old captures remain unmeasured",
    "bindings": [
      {
        "field": "activeViewSessions",
        "pointId": "desktop-renderer.message-cache"
      }
    ],
    "capability": "D01",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "explicitBindings": [
      {
        "field": "activeViewSessions",
        "pointId": "desktop-renderer.message-cache"
      }
    ],
    "name": "activeViewSessions",
    "pointIds": [
      "desktop-renderer.message-cache"
    ],
    "reportExpectation": true,
    "required": false,
    "scope": "Message-store reference inventory; characters are UTF-16 estimator units, not bytes",
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Memory diagnostics in SDK versions that declare this point; absent old captures remain unmeasured",
    "bindings": [
      {
        "field": "protectedSessions",
        "pointId": "desktop-renderer.message-cache"
      }
    ],
    "capability": "D01",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "explicitBindings": [
      {
        "field": "protectedSessions",
        "pointId": "desktop-renderer.message-cache"
      }
    ],
    "name": "protectedSessions",
    "pointIds": [
      "desktop-renderer.message-cache"
    ],
    "reportExpectation": true,
    "required": false,
    "scope": "Message-store reference inventory; characters are UTF-16 estimator units, not bytes",
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Memory diagnostics in SDK versions that declare this point; absent old captures remain unmeasured",
    "bindings": [
      {
        "field": "messageBudget",
        "pointId": "desktop-renderer.message-cache"
      }
    ],
    "capability": "D01",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "explicitBindings": [
      {
        "field": "messageBudget",
        "pointId": "desktop-renderer.message-cache"
      }
    ],
    "name": "messageBudget",
    "pointIds": [
      "desktop-renderer.message-cache"
    ],
    "reportExpectation": true,
    "required": false,
    "scope": "Message-store reference inventory; characters are UTF-16 estimator units, not bytes",
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Memory diagnostics in SDK versions that declare this point; absent old captures remain unmeasured",
    "bindings": [
      {
        "field": "characterBudget",
        "pointId": "desktop-renderer.message-cache"
      }
    ],
    "capability": "D01",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "explicitBindings": [
      {
        "field": "characterBudget",
        "pointId": "desktop-renderer.message-cache"
      }
    ],
    "name": "characterBudget",
    "pointIds": [
      "desktop-renderer.message-cache"
    ],
    "reportExpectation": true,
    "required": false,
    "scope": "Message-store reference inventory; characters are UTF-16 estimator units, not bytes",
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Memory diagnostics in SDK versions that declare this point; absent old captures remain unmeasured",
    "bindings": [
      {
        "field": "removedRows",
        "pointId": "desktop-renderer.message-cache-release"
      }
    ],
    "capability": "D01",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "explicitBindings": [
      {
        "field": "removedRows",
        "pointId": "desktop-renderer.message-cache-release"
      }
    ],
    "name": "removedRows",
    "pointIds": [
      "desktop-renderer.message-cache-release"
    ],
    "reportExpectation": true,
    "required": false,
    "scope": "After production purge/soft eviction; removed references do not prove heap or RSS release",
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Memory diagnostics in SDK versions that declare this point; absent old captures remain unmeasured",
    "bindings": [
      {
        "field": "removedCharacters",
        "pointId": "desktop-renderer.message-cache-release"
      }
    ],
    "capability": "D01",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "explicitBindings": [
      {
        "field": "removedCharacters",
        "pointId": "desktop-renderer.message-cache-release"
      }
    ],
    "name": "removedCharacters",
    "pointIds": [
      "desktop-renderer.message-cache-release"
    ],
    "reportExpectation": true,
    "required": false,
    "scope": "After production purge/soft eviction; removed references do not prove heap or RSS release",
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Memory diagnostics in SDK versions that declare this point; absent old captures remain unmeasured",
    "bindings": [
      {
        "field": "remainingRows",
        "pointId": "desktop-renderer.message-cache-release"
      }
    ],
    "capability": "D01",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "explicitBindings": [
      {
        "field": "remainingRows",
        "pointId": "desktop-renderer.message-cache-release"
      }
    ],
    "name": "remainingRows",
    "pointIds": [
      "desktop-renderer.message-cache-release"
    ],
    "reportExpectation": true,
    "required": false,
    "scope": "After production purge/soft eviction; removed references do not prove heap or RSS release",
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Memory diagnostics in SDK versions that declare this point; absent old captures remain unmeasured",
    "bindings": [
      {
        "field": "remainingCharacters",
        "pointId": "desktop-renderer.message-cache-release"
      }
    ],
    "capability": "D01",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "explicitBindings": [
      {
        "field": "remainingCharacters",
        "pointId": "desktop-renderer.message-cache-release"
      }
    ],
    "name": "remainingCharacters",
    "pointIds": [
      "desktop-renderer.message-cache-release"
    ],
    "reportExpectation": true,
    "required": false,
    "scope": "After production purge/soft eviction; removed references do not prove heap or RSS release",
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "count"
  },
  {
    "aliases": [
      "batchCount"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D01",
    "eventRequired": false,
    "name": "batchCount",
    "pointIds": [
      "desktop-renderer.resource"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "count"
  },
  {
    "aliases": [
      "count"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D01",
    "eventRequired": false,
    "name": "count",
    "pointIds": [
      "desktop-renderer.resource"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "count"
  },
  {
    "aliases": [
      "durationMs"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D01",
    "eventRequired": false,
    "name": "durationMs",
    "pointIds": [
      "desktop-renderer.resource"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "jsUsed",
        "pointId": "desktop-renderer.resource"
      },
      {
        "field": "jsUsed",
        "pointId": "desktop-resource.main-js"
      }
    ],
    "capability": "D01",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "jsUsed",
    "pointIds": [
      "desktop-renderer.resource",
      "desktop-resource.main-js"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [
      "latestAgeMs"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D01",
    "eventRequired": false,
    "name": "latestAgeMs",
    "pointIds": [
      "desktop-renderer.resource"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "ms"
  },
  {
    "aliases": [
      "limit"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D01",
    "eventRequired": false,
    "name": "limit",
    "pointIds": [
      "desktop-renderer.resource"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "oilpan",
        "pointId": "desktop-renderer.resource"
      },
      {
        "field": "oilpan",
        "pointId": "desktop-resource.sample"
      }
    ],
    "capability": "D01",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "oilpan",
    "pointIds": [
      "desktop-renderer.resource",
      "desktop-resource.sample"
    ],
    "policyReason": "whole-renderer-oilpan-is-not-target-isolate-cppheap",
    "policyStatus": "deprecated-replaced",
    "replacementRefs": [
      "D01:targetIsolateCppHeapBytes"
    ],
    "reportExpectation": true,
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [
      "rangeEnd"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D01",
    "eventRequired": false,
    "name": "rangeEnd",
    "pointIds": [
      "desktop-renderer.resource"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "count"
  },
  {
    "aliases": [
      "rangeStart"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D01",
    "eventRequired": false,
    "name": "rangeStart",
    "pointIds": [
      "desktop-renderer.resource"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D01",
    "eventRequired": false,
    "name": "rendererGcPause",
    "pointIds": [
      "desktop-renderer.resource"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "ms"
  },
  {
    "aliases": [
      "size"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D01",
    "eventRequired": false,
    "name": "size",
    "pointIds": [
      "desktop-renderer.resource"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [
      "version"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D01",
    "eventRequired": false,
    "name": "version",
    "pointIds": [
      "desktop-renderer.resource"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D01",
    "eventRequired": false,
    "name": "cpuCumulativeMs",
    "pointIds": [
      "desktop-resource.external-process"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D01",
    "eventRequired": false,
    "name": "cpuDeltaMs",
    "pointIds": [
      "desktop-resource.external-process"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D01",
    "eventRequired": false,
    "name": "privateCommitBytes",
    "pointIds": [
      "desktop-resource.external-process"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D01",
    "eventRequired": false,
    "name": "sampleCostMs",
    "pointIds": [
      "desktop-resource.external-process"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D01",
    "eventRequired": false,
    "name": "wallIntervalMs",
    "pointIds": [
      "desktop-resource.external-process"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D01",
    "eventRequired": false,
    "name": "workingSetBytes",
    "pointIds": [
      "desktop-resource.external-process"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D01",
    "eventRequired": false,
    "name": "actualInterval",
    "pointIds": [
      "desktop-resource.main-js"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "arrayBuffer",
        "pointId": "desktop-resource.main-js"
      }
    ],
    "capability": "D01",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "arrayBuffer",
    "pointIds": [
      "desktop-resource.main-js"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D01",
    "eventRequired": false,
    "name": "collectorSampleCost",
    "pointIds": [
      "desktop-resource.main-js"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "external",
        "pointId": "desktop-resource.main-js"
      }
    ],
    "capability": "D01",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "external",
    "pointIds": [
      "desktop-resource.main-js"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "jsLimit",
        "pointId": "desktop-resource.main-js"
      }
    ],
    "capability": "D01",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "jsLimit",
    "pointIds": [
      "desktop-resource.main-js"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D01",
    "eventRequired": false,
    "name": "nativeMalloc",
    "pointIds": [
      "desktop-resource.main-js"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D01",
    "eventRequired": false,
    "name": "rss",
    "pointIds": [
      "desktop-resource.main-js"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [
      "systemCommitBytes"
    ],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "systemCommit",
        "pointId": "desktop-resource.main-js"
      },
      {
        "field": "systemCommitBytes",
        "pointId": "desktop-resource.system"
      }
    ],
    "capability": "D01",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "systemCommit",
    "pointIds": [
      "desktop-resource.main-js",
      "desktop-resource.system"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "Memory diagnostics in SDK versions that declare this point; absent old captures remain unmeasured",
    "bindings": [
      {
        "field": "jsTotal",
        "pointId": "desktop-resource.main-js"
      }
    ],
    "capability": "D01",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "explicitBindings": [
      {
        "field": "jsTotal",
        "pointId": "desktop-resource.main-js"
      }
    ],
    "name": "jsTotal",
    "pointIds": [
      "desktop-resource.main-js"
    ],
    "reportExpectation": true,
    "required": false,
    "scope": "Main V8 isolate aggregate; not whole process memory",
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "Memory diagnostics in SDK versions that declare this point; absent old captures remain unmeasured",
    "bindings": [
      {
        "field": "jsAvailable",
        "pointId": "desktop-resource.main-js"
      }
    ],
    "capability": "D01",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "explicitBindings": [
      {
        "field": "jsAvailable",
        "pointId": "desktop-resource.main-js"
      }
    ],
    "name": "jsAvailable",
    "pointIds": [
      "desktop-resource.main-js"
    ],
    "reportExpectation": true,
    "required": false,
    "scope": "Main V8 isolate aggregate; not whole process memory",
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "Memory diagnostics in SDK versions that declare this point; absent old captures remain unmeasured",
    "bindings": [
      {
        "field": "nativeContexts",
        "pointId": "desktop-resource.main-js"
      }
    ],
    "capability": "D01",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "explicitBindings": [
      {
        "field": "nativeContexts",
        "pointId": "desktop-resource.main-js"
      }
    ],
    "name": "nativeContexts",
    "pointIds": [
      "desktop-resource.main-js"
    ],
    "reportExpectation": true,
    "required": false,
    "scope": "Main V8 context inventory",
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Memory diagnostics in SDK versions that declare this point; absent old captures remain unmeasured",
    "bindings": [
      {
        "field": "detachedContexts",
        "pointId": "desktop-resource.main-js"
      }
    ],
    "capability": "D01",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "explicitBindings": [
      {
        "field": "detachedContexts",
        "pointId": "desktop-resource.main-js"
      }
    ],
    "name": "detachedContexts",
    "pointIds": [
      "desktop-resource.main-js"
    ],
    "reportExpectation": true,
    "required": false,
    "scope": "Main V8 context inventory",
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D01",
    "eventRequired": false,
    "name": "cpuCumulative",
    "pointIds": [
      "desktop-resource.sample"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D01",
    "eventRequired": false,
    "name": "cpuDelta",
    "pointIds": [
      "desktop-resource.sample"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D01",
    "eventRequired": false,
    "name": "cpuPercentOneCore",
    "pointIds": [
      "desktop-resource.sample"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "percent-one-core"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D01",
    "eventRequired": false,
    "name": "cpuWallInterval",
    "pointIds": [
      "desktop-resource.sample"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "ms"
  },
  {
    "aliases": [
      "privateCommitBytes"
    ],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "privateCommitBytes",
        "pointId": "desktop-resource.external-process"
      },
      {
        "field": "privateCommit",
        "pointId": "desktop-resource.sample"
      },
      {
        "field": "privateCommit",
        "pointId": "desktop-window.memory"
      }
    ],
    "capability": "D01",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "privateCommit",
    "pointIds": [
      "desktop-resource.external-process",
      "desktop-resource.sample",
      "desktop-window.memory"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [
      "workingSetBytes"
    ],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "workingSetBytes",
        "pointId": "desktop-resource.external-process"
      },
      {
        "field": "workingSet",
        "pointId": "desktop-resource.sample"
      },
      {
        "field": "workingSet",
        "pointId": "desktop-window.memory"
      }
    ],
    "capability": "D01",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "workingSet",
    "pointIds": [
      "desktop-resource.external-process",
      "desktop-resource.sample",
      "desktop-window.memory"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D01",
    "eventRequired": false,
    "name": "sample",
    "pointIds": [
      "desktop-resource.sample-failed"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D01",
    "eventRequired": false,
    "name": "systemCommitBytes",
    "pointIds": [
      "desktop-resource.system"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D01",
    "eventRequired": false,
    "name": "systemCommitLimitBytes",
    "pointIds": [
      "desktop-resource.system"
    ],
    "required": false,
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [
      "batchCount"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D11",
    "eventRequired": false,
    "name": "batchCount",
    "pointIds": [
      "desktop-stream.commit",
      "desktop-stream.dom-proxy",
      "desktop-stream.enqueue",
      "desktop-stream.flush",
      "desktop-stream.parse",
      "desktop-stream.recv",
      "desktop-stream.skipped",
      "desktop-stream.store",
      "desktop-stream.terminal"
    ],
    "required": false,
    "sourceCapabilities": [
      "D11"
    ],
    "unit": "count"
  },
  {
    "aliases": [
      "count"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D11",
    "eventRequired": false,
    "name": "count",
    "pointIds": [
      "desktop-stream.commit",
      "desktop-stream.dom-proxy",
      "desktop-stream.enqueue",
      "desktop-stream.flush",
      "desktop-stream.parse",
      "desktop-stream.recv",
      "desktop-stream.skipped",
      "desktop-stream.store",
      "desktop-stream.terminal"
    ],
    "required": false,
    "sourceCapabilities": [
      "D11"
    ],
    "unit": "count"
  },
  {
    "aliases": [
      "durationMs"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D11",
    "eventRequired": false,
    "name": "durationMs",
    "pointIds": [
      "desktop-stream.commit",
      "desktop-stream.dom-proxy",
      "desktop-stream.enqueue",
      "desktop-stream.flush",
      "desktop-stream.parse",
      "desktop-stream.recv",
      "desktop-stream.skipped",
      "desktop-stream.store",
      "desktop-stream.terminal"
    ],
    "required": false,
    "sourceCapabilities": [
      "D11"
    ],
    "unit": "ms"
  },
  {
    "aliases": [
      "latestAgeMs"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D11",
    "eventRequired": false,
    "name": "latestAgeMs",
    "pointIds": [
      "desktop-stream.commit",
      "desktop-stream.dom-proxy",
      "desktop-stream.enqueue",
      "desktop-stream.flush",
      "desktop-stream.parse",
      "desktop-stream.recv",
      "desktop-stream.skipped",
      "desktop-stream.store",
      "desktop-stream.terminal"
    ],
    "required": false,
    "sourceCapabilities": [
      "D11"
    ],
    "unit": "ms"
  },
  {
    "aliases": [
      "limit"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D11",
    "eventRequired": false,
    "name": "limit",
    "pointIds": [
      "desktop-stream.commit",
      "desktop-stream.dom-proxy",
      "desktop-stream.enqueue",
      "desktop-stream.flush",
      "desktop-stream.parse",
      "desktop-stream.recv",
      "desktop-stream.skipped",
      "desktop-stream.store",
      "desktop-stream.terminal"
    ],
    "required": false,
    "sourceCapabilities": [
      "D11"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [
      "rangeEnd"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D11",
    "eventRequired": false,
    "name": "rangeEnd",
    "pointIds": [
      "desktop-stream.commit",
      "desktop-stream.dom-proxy",
      "desktop-stream.enqueue",
      "desktop-stream.flush",
      "desktop-stream.parse",
      "desktop-stream.recv",
      "desktop-stream.skipped",
      "desktop-stream.store",
      "desktop-stream.terminal"
    ],
    "required": false,
    "sourceCapabilities": [
      "D11"
    ],
    "unit": "count"
  },
  {
    "aliases": [
      "rangeStart"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D11",
    "eventRequired": false,
    "name": "rangeStart",
    "pointIds": [
      "desktop-stream.commit",
      "desktop-stream.dom-proxy",
      "desktop-stream.enqueue",
      "desktop-stream.flush",
      "desktop-stream.parse",
      "desktop-stream.recv",
      "desktop-stream.skipped",
      "desktop-stream.store",
      "desktop-stream.terminal"
    ],
    "required": false,
    "sourceCapabilities": [
      "D11"
    ],
    "unit": "count"
  },
  {
    "aliases": [
      "size"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D11",
    "eventRequired": false,
    "name": "size",
    "pointIds": [
      "desktop-stream.commit",
      "desktop-stream.dom-proxy",
      "desktop-stream.enqueue",
      "desktop-stream.flush",
      "desktop-stream.parse",
      "desktop-stream.recv",
      "desktop-stream.skipped",
      "desktop-stream.store",
      "desktop-stream.terminal"
    ],
    "required": false,
    "sourceCapabilities": [
      "D11"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [
      "version"
    ],
    "applicableWhen": "unavailable-with-explicit-measurement-reason-or-not-applicable",
    "capability": "D11",
    "eventRequired": false,
    "name": "version",
    "pointIds": [
      "desktop-stream.commit",
      "desktop-stream.dom-proxy",
      "desktop-stream.enqueue",
      "desktop-stream.flush",
      "desktop-stream.parse",
      "desktop-stream.recv",
      "desktop-stream.skipped",
      "desktop-stream.store",
      "desktop-stream.terminal"
    ],
    "required": false,
    "sourceCapabilities": [
      "D11"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "commitCount",
        "pointId": "desktop-stream.commit"
      }
    ],
    "capability": "D11",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "commitCount",
    "pointIds": [
      "desktop-stream.commit"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D11"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "visibilityDelay",
        "pointId": "desktop-stream.dom-proxy"
      }
    ],
    "capability": "D11",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "visibilityDelay",
    "pointIds": [
      "desktop-stream.dom-proxy"
    ],
    "policyReason": "physical-presentation-feedback-not-exposed",
    "policyStatus": "optional-deferred",
    "replacementRefs": [],
    "reportExpectation": true,
    "required": false,
    "sourceCapabilities": [
      "D11"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "not-emitted-by-older-producer",
    "capability": "D11",
    "eventRequired": false,
    "name": "textDeltaCount",
    "pointIds": [
      "desktop-stream.recv"
    ],
    "required": false,
    "sourceCapabilities": [
      "D11"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "flushCount",
        "pointId": "desktop-stream.store"
      }
    ],
    "capability": "D11",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "flushCount",
    "pointIds": [
      "desktop-stream.store"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D11"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D12",
    "eventRequired": false,
    "name": "readBytes",
    "pointIds": [
      "engine-filesystem-read"
    ],
    "required": false,
    "sourceCapabilities": [
      "D12"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "duration",
        "pointId": "engine-filesystem-read-span"
      },
      {
        "field": "duration",
        "pointId": "engine-git-invocation-span"
      },
      {
        "field": "duration",
        "pointId": "engine-mcp-stdio-response"
      },
      {
        "field": "duration",
        "pointId": "engine-pi-preparation"
      },
      {
        "field": "duration",
        "pointId": "engine-process-sync-spawn-span"
      },
      {
        "field": "duration",
        "pointId": "engine-skill-prepare-span"
      },
      {
        "field": "duration",
        "pointId": "engine-snapshot-scan-span"
      },
      {
        "field": "duration",
        "pointId": "engine-tool-result"
      }
    ],
    "capability": "D12",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "duration",
    "pointIds": [
      "engine-filesystem-read-span",
      "engine-git-invocation-span",
      "engine-mcp-stdio-response",
      "engine-pi-preparation",
      "engine-process-sync-spawn-span",
      "engine-skill-prepare-span",
      "engine-snapshot-scan-span",
      "engine-tool-result"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D12"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D12",
    "eventRequired": false,
    "name": "stderrBytes",
    "pointIds": [
      "engine-git-result",
      "engine-process-sync-result"
    ],
    "required": false,
    "sourceCapabilities": [
      "D12"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D12",
    "eventRequired": false,
    "name": "stdoutBytes",
    "pointIds": [
      "engine-git-result",
      "engine-process-sync-result"
    ],
    "required": false,
    "sourceCapabilities": [
      "D12"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D06",
    "eventRequired": false,
    "name": "duration",
    "pointIds": [
      "engine-http-physical-end",
      "engine-pi-request-control",
      "engine-proxy-request-end",
      "engine-request-failed"
    ],
    "required": false,
    "sourceCapabilities": [
      "D06"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "timeToHeaders",
        "pointId": "engine-http-physical-headers"
      },
      {
        "field": "timeToHeaders",
        "pointId": "engine-request-headers"
      }
    ],
    "capability": "D06",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "timeToHeaders",
    "pointIds": [
      "engine-http-physical-headers",
      "engine-request-headers"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D06"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "physicalRequestCount",
        "pointId": "engine-http-physical-sent"
      },
      {
        "field": "physicalRequestCount",
        "pointId": "engine-proxy-request-sent"
      }
    ],
    "capability": "D06",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "physicalRequestCount",
    "pointIds": [
      "engine-http-physical-sent",
      "engine-proxy-request-sent"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D06"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D06",
    "eventRequired": false,
    "name": "contentLength",
    "pointIds": [
      "engine-http-physical-start"
    ],
    "required": false,
    "sourceCapabilities": [
      "D06"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D06",
    "eventRequired": false,
    "name": "physicalAttemptCount",
    "pointIds": [
      "engine-http-physical-start",
      "engine-proxy-request-create"
    ],
    "required": false,
    "sourceCapabilities": [
      "D06"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D02",
    "eventRequired": false,
    "name": "connectAttempt",
    "pointIds": [
      "engine-http-proxy-connect"
    ],
    "required": false,
    "sourceCapabilities": [
      "D02"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D02",
    "eventRequired": false,
    "name": "duration",
    "pointIds": [
      "engine-mcp-bridge-connect-span",
      "engine-mcp-close-span",
      "engine-mcp-connect-span",
      "engine-mcp-stdio-start-span"
    ],
    "required": false,
    "sourceCapabilities": [
      "D02"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D03",
    "eventRequired": false,
    "name": "duration",
    "pointIds": [
      "engine-mcp-schema-compile-span"
    ],
    "required": false,
    "sourceCapabilities": [
      "D03"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D12",
    "eventRequired": false,
    "name": "requestCount",
    "pointIds": [
      "engine-mcp-stdio-request"
    ],
    "required": false,
    "sourceCapabilities": [
      "D12"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D15",
    "eventRequired": false,
    "name": "observerDuration",
    "pointIds": [
      "engine-observer-request-cost"
    ],
    "required": false,
    "sourceCapabilities": [
      "D15"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D10",
    "eventRequired": false,
    "name": "firstBody",
    "pointIds": [
      "engine-pi-first-body",
      "engine-utility-first-body"
    ],
    "required": false,
    "sourceCapabilities": [
      "D10"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D07",
    "eventRequired": false,
    "name": "messageUpdateCount",
    "pointIds": [
      "engine-pi-message-update-batch"
    ],
    "required": false,
    "sourceCapabilities": [
      "D07"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "cachedTokens",
        "pointId": "engine-pi-request-cache-usage"
      },
      {
        "field": "cachedTokens",
        "pointId": "engine-pi-request-segment"
      }
    ],
    "capability": "D09",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "cachedTokens",
    "pointIds": [
      "engine-pi-request-cache-usage",
      "engine-pi-request-segment"
    ],
    "policyReason": "provider-segment-cache-hit-not-exposed",
    "policyStatus": "optional-deferred",
    "replacementRefs": [],
    "reportExpectation": true,
    "required": false,
    "sourceCapabilities": [
      "D09"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "provider-did-not-return-cache-write",
    "capability": "D09",
    "eventRequired": false,
    "name": "cacheWriteTokens",
    "pointIds": [
      "engine-pi-request-cache-usage"
    ],
    "required": false,
    "sourceCapabilities": [
      "D09"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "embeddedImageCount",
        "pointId": "engine-pi-request-images"
      },
      {
        "field": "embeddedImageCount",
        "pointId": "engine-request-images"
      }
    ],
    "capability": "D08",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "embeddedImageCount",
    "pointIds": [
      "engine-pi-request-images",
      "engine-request-images"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D08"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D08",
    "eventRequired": false,
    "name": "externalImageCount",
    "pointIds": [
      "engine-pi-request-images",
      "engine-request-images"
    ],
    "required": false,
    "sourceCapabilities": [
      "D08"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "imageBase64Bytes",
        "pointId": "engine-pi-request-images"
      },
      {
        "field": "imageBase64Bytes",
        "pointId": "engine-request-images"
      }
    ],
    "capability": "D08",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "imageBase64Bytes",
    "pointIds": [
      "engine-pi-request-images",
      "engine-request-images"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D08"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "imageDecodedBytes",
        "pointId": "engine-pi-request-images"
      },
      {
        "field": "imageDecodedBytes",
        "pointId": "engine-request-images"
      }
    ],
    "capability": "D08",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "imageDecodedBytes",
    "pointIds": [
      "engine-pi-request-images",
      "engine-request-images"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D08"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D15",
    "eventRequired": false,
    "name": "duration",
    "pointIds": [
      "engine-pi-request-observer-cost"
    ],
    "required": false,
    "sourceCapabilities": [
      "D15"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "bodyBytes",
        "pointId": "engine-pi-request-payload"
      },
      {
        "field": "bodyBytes",
        "pointId": "engine-request-payload"
      }
    ],
    "capability": "D08",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "bodyBytes",
    "pointIds": [
      "engine-pi-request-payload",
      "engine-request-payload"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D08"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D08",
    "eventRequired": false,
    "name": "nativeFetchInvocationCount",
    "pointIds": [
      "engine-pi-request-payload"
    ],
    "required": false,
    "sourceCapabilities": [
      "D08"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D08",
    "eventRequired": false,
    "name": "physicalRequestCount",
    "pointIds": [
      "engine-pi-request-payload"
    ],
    "required": false,
    "sourceCapabilities": [
      "D08"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D12",
    "eventRequired": false,
    "name": "preparation",
    "pointIds": [
      "engine-pi-request-preparation",
      "engine-pi-request-prepared"
    ],
    "required": false,
    "sourceCapabilities": [
      "D12"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D12",
    "eventRequired": false,
    "name": "messageCount",
    "pointIds": [
      "engine-pi-request-prepared"
    ],
    "required": false,
    "sourceCapabilities": [
      "D12"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D12",
    "eventRequired": false,
    "name": "observerProjection",
    "pointIds": [
      "engine-pi-request-prepared"
    ],
    "required": false,
    "sourceCapabilities": [
      "D12"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D12",
    "eventRequired": false,
    "name": "projectionBytes",
    "pointIds": [
      "engine-pi-request-prepared"
    ],
    "required": false,
    "sourceCapabilities": [
      "D12"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D12",
    "eventRequired": false,
    "name": "toolCount",
    "pointIds": [
      "engine-pi-request-prepared"
    ],
    "required": false,
    "sourceCapabilities": [
      "D12"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "missing-thinking-start/missing-thinking-end/clock-invalid",
    "capability": "D10",
    "eventRequired": false,
    "name": "observedReasoningStreamDuration",
    "pointIds": [
      "engine-pi-request-reasoning-timing"
    ],
    "required": false,
    "sourceCapabilities": [
      "D10"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "provider-internal-duration-not-exposed",
    "capability": "D10",
    "eventRequired": false,
    "name": "reasoningDuration",
    "pointIds": [
      "engine-pi-request-reasoning-timing"
    ],
    "required": false,
    "sourceCapabilities": [
      "D10"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D09",
    "eventRequired": false,
    "name": "utf8Bytes",
    "pointIds": [
      "engine-pi-request-segment",
      "engine-prompt-source",
      "engine-request-prompt-segment"
    ],
    "required": false,
    "sourceCapabilities": [
      "D09"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "toolCount",
        "pointId": "engine-pi-request-structure"
      },
      {
        "field": "toolCount",
        "pointId": "engine-request-cache-conditions"
      }
    ],
    "capability": "D09",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "toolCount",
    "pointIds": [
      "engine-pi-request-structure",
      "engine-request-cache-conditions"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D09"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D10",
    "eventRequired": false,
    "name": "cacheReadTokens",
    "pointIds": [
      "engine-pi-request-usage",
      "engine-pi-usage",
      "engine-turn-native-usage",
      "engine-utility-usage"
    ],
    "required": false,
    "sourceCapabilities": [
      "D10"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D10",
    "eventRequired": false,
    "name": "cacheWriteTokens",
    "pointIds": [
      "engine-pi-request-usage",
      "engine-pi-usage",
      "engine-utility-usage"
    ],
    "required": false,
    "sourceCapabilities": [
      "D10"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D10",
    "eventRequired": false,
    "name": "inputTokens",
    "pointIds": [
      "engine-pi-request-usage",
      "engine-pi-usage",
      "engine-turn-native-usage",
      "engine-utility-usage"
    ],
    "required": false,
    "sourceCapabilities": [
      "D10"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D10",
    "eventRequired": false,
    "name": "outputTokens",
    "pointIds": [
      "engine-pi-request-usage",
      "engine-pi-usage",
      "engine-turn-native-usage",
      "engine-utility-usage"
    ],
    "required": false,
    "sourceCapabilities": [
      "D10"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "reasoningTokens",
        "pointId": "engine-pi-request-usage"
      },
      {
        "field": "reasoningTokens",
        "pointId": "engine-pi-usage"
      },
      {
        "field": "reasoningTokens",
        "pointId": "engine-turn-native-usage"
      },
      {
        "field": "reasoningTokens",
        "pointId": "engine-utility-usage"
      }
    ],
    "capability": "D10",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "reasoningTokens",
    "pointIds": [
      "engine-pi-request-usage",
      "engine-pi-usage",
      "engine-turn-native-usage",
      "engine-utility-usage"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D10"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D06",
    "eventRequired": false,
    "name": "attemptOrdinal",
    "pointIds": [
      "engine-pi-retry",
      "engine-utility-attempt"
    ],
    "required": false,
    "sourceCapabilities": [
      "D06"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D06",
    "eventRequired": false,
    "name": "plannedBackoff",
    "pointIds": [
      "engine-pi-retry"
    ],
    "required": false,
    "sourceCapabilities": [
      "D06"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "observedLifetime",
        "pointId": "engine-process-exit"
      },
      {
        "field": "observedLifetime",
        "pointId": "engine-runtime-lifecycle"
      }
    ],
    "capability": "D02",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "observedLifetime",
    "pointIds": [
      "engine-process-exit",
      "engine-runtime-lifecycle"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D02"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "osStartTime",
        "pointId": "engine-process-spawn"
      },
      {
        "field": "osStartTime",
        "pointId": "engine-runtime-lifecycle"
      }
    ],
    "capability": "D02",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "osStartTime",
    "pointIds": [
      "engine-process-spawn",
      "engine-runtime-lifecycle"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D02"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D06",
    "eventRequired": false,
    "name": "bodyBytes",
    "pointIds": [
      "engine-proxy-request-create"
    ],
    "required": false,
    "sourceCapabilities": [
      "D06"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "not-observed-at-this-proxy-boundary",
    "capability": "D06",
    "eventRequired": false,
    "name": "chunkCount",
    "pointIds": [
      "engine-proxy-request-end"
    ],
    "required": false,
    "sourceCapabilities": [
      "D06"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "not-observed-at-this-proxy-boundary",
    "capability": "D06",
    "eventRequired": false,
    "name": "responseBytes",
    "pointIds": [
      "engine-proxy-request-end"
    ],
    "required": false,
    "sourceCapabilities": [
      "D06"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D07",
    "eventRequired": false,
    "name": "ageSamples",
    "pointIds": [
      "engine-queue-batch"
    ],
    "required": false,
    "sourceCapabilities": [
      "D07"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D07",
    "eventRequired": false,
    "name": "ageUnavailable",
    "pointIds": [
      "engine-queue-batch"
    ],
    "required": false,
    "sourceCapabilities": [
      "D07"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D07",
    "eventRequired": false,
    "name": "depth",
    "pointIds": [
      "engine-queue-batch"
    ],
    "required": false,
    "sourceCapabilities": [
      "D07"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D07",
    "eventRequired": false,
    "name": "dequeue",
    "pointIds": [
      "engine-queue-batch"
    ],
    "required": false,
    "sourceCapabilities": [
      "D07"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D07",
    "eventRequired": false,
    "name": "enqueue",
    "pointIds": [
      "engine-queue-batch"
    ],
    "required": false,
    "sourceCapabilities": [
      "D07"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D07",
    "eventRequired": false,
    "name": "maxDepth",
    "pointIds": [
      "engine-queue-batch"
    ],
    "required": false,
    "sourceCapabilities": [
      "D07"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D07",
    "eventRequired": false,
    "name": "maxSampledAge",
    "pointIds": [
      "engine-queue-batch"
    ],
    "required": false,
    "sourceCapabilities": [
      "D07"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D07",
    "eventRequired": false,
    "name": "discarded",
    "pointIds": [
      "engine-queue-clear"
    ],
    "required": false,
    "sourceCapabilities": [
      "D07"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "fetchInvocationCount",
        "pointId": "engine-request-dispatch"
      }
    ],
    "capability": "D06",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "fetchInvocationCount",
    "pointIds": [
      "engine-request-dispatch"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D06"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "mixed-or-unavailable-native-text-boundary",
    "capability": "D06",
    "eventRequired": false,
    "name": "dispatchedTextBytes",
    "pointIds": [
      "engine-request-input-dispatch"
    ],
    "required": false,
    "sourceCapabilities": [
      "D06"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D10",
    "eventRequired": false,
    "name": "thinkingBudgetTokens",
    "pointIds": [
      "engine-request-reasoning"
    ],
    "required": false,
    "sourceCapabilities": [
      "D10"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D09",
    "eventRequired": false,
    "name": "segments",
    "pointIds": [
      "engine-request-structure-unavailable"
    ],
    "required": false,
    "sourceCapabilities": [
      "D09"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D09",
    "eventRequired": false,
    "name": "toolsetUtf8Bytes",
    "pointIds": [
      "engine-request-toolset"
    ],
    "required": false,
    "sourceCapabilities": [
      "D09"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "host-process-birth-not-observed-or-clock-invalid",
    "capability": "D02",
    "eventRequired": false,
    "name": "birthProbeLatency",
    "pointIds": [
      "engine-runtime-lifecycle"
    ],
    "required": false,
    "sourceCapabilities": [
      "D02"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "eligibleFileBytes",
        "pointId": "engine-snapshot-scan-result"
      }
    ],
    "capability": "D12",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "eligibleFileBytes",
    "pointIds": [
      "engine-snapshot-scan-result"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D12"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D12",
    "eventRequired": false,
    "name": "includedFiles",
    "pointIds": [
      "engine-snapshot-scan-result"
    ],
    "required": false,
    "sourceCapabilities": [
      "D12"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D12",
    "eventRequired": false,
    "name": "skippedFiles",
    "pointIds": [
      "engine-snapshot-scan-result"
    ],
    "required": false,
    "sourceCapabilities": [
      "D12"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "statusEntries",
        "pointId": "engine-snapshot-scan-result"
      }
    ],
    "capability": "D12",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "statusEntries",
    "pointIds": [
      "engine-snapshot-scan-result"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D12"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "untrackedFiles",
        "pointId": "engine-snapshot-scan-result"
      }
    ],
    "capability": "D12",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "untrackedFiles",
    "pointIds": [
      "engine-snapshot-scan-result"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D12"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D12",
    "eventRequired": false,
    "name": "resultTextBytes",
    "pointIds": [
      "engine-tool-result"
    ],
    "required": false,
    "sourceCapabilities": [
      "D12"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "product-turn-v1: actual Session.send entry to product terminal in one process clock; native receipt lifetime and pre-dispatch exits do not satisfy this definition",
    "bindings": [
      {
        "field": "duration",
        "pointId": "engine-turn-native-closed"
      },
      {
        "field": "duration",
        "pointId": "engine-turn-product-summary"
      }
    ],
    "capability": "D07",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "duration",
    "pointIds": [
      "engine-turn-native-closed",
      "engine-turn-product-summary"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D07"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "product-turn-v1: actual unique executed tool IDs within this send; intentions/unproven coverage remain null; old native counts not reinterpreted",
    "bindings": [
      {
        "field": "toolCount",
        "pointId": "engine-turn-native-closed"
      },
      {
        "field": "toolCount",
        "pointId": "engine-turn-product-summary"
      }
    ],
    "capability": "D07",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "toolCount",
    "pointIds": [
      "engine-turn-native-closed",
      "engine-turn-product-summary"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D07"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
    "capability": "D10",
    "eventRequired": false,
    "name": "cacheCreateTokens",
    "pointIds": [
      "engine-turn-native-usage"
    ],
    "required": false,
    "sourceCapabilities": [
      "D10"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "explicit-measurement-reason-at-this-boundary",
    "capability": "D07",
    "eventRequired": false,
    "name": "enqueueToTerminalDuration",
    "pointIds": [
      "engine-turn-product-summary"
    ],
    "required": false,
    "sourceCapabilities": [
      "D07"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "explicit-measurement-reason-at-this-boundary",
    "capability": "D07",
    "eventRequired": false,
    "name": "startMonotonicMs",
    "pointIds": [
      "engine-turn-product-summary"
    ],
    "required": false,
    "sourceCapabilities": [
      "D07"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "explicit-measurement-reason-at-this-boundary",
    "capability": "D07",
    "eventRequired": false,
    "name": "endMonotonicMs",
    "pointIds": [
      "engine-turn-product-summary"
    ],
    "required": false,
    "sourceCapabilities": [
      "D07"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "explicit-measurement-reason-at-this-boundary",
    "capability": "D07",
    "eventRequired": false,
    "name": "enqueueMonotonicMs",
    "pointIds": [
      "engine-turn-product-summary"
    ],
    "required": false,
    "sourceCapabilities": [
      "D07"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "Explicit measurement status/missingReason identifies platform or trigger availability.",
    "capability": "D14",
    "eventRequired": false,
    "name": "observerBytes",
    "pointIds": [
      "platform.build.observer-cost"
    ],
    "required": false,
    "sourceCapabilities": [
      "D14"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "Explicit measurement status/missingReason identifies platform or trigger availability.",
    "capability": "D14",
    "eventRequired": false,
    "name": "observerCpu",
    "pointIds": [
      "platform.build.observer-cost"
    ],
    "required": false,
    "sourceCapabilities": [
      "D14"
    ],
    "unit": "us"
  },
  {
    "aliases": [],
    "applicableWhen": "Explicit measurement status/missingReason identifies platform or trigger availability.",
    "capability": "D14",
    "eventRequired": false,
    "name": "probeWall",
    "pointIds": [
      "platform.build.observer-sample"
    ],
    "required": false,
    "sourceCapabilities": [
      "D14"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "cpuCumulative",
        "pointId": "platform.build.process-sample"
      },
      {
        "field": "cpuCumulative",
        "pointId": "platform.build.process-start"
      }
    ],
    "capability": "D14",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "cpuCumulative",
    "pointIds": [
      "platform.build.process-sample",
      "platform.build.process-start"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D14"
    ],
    "unit": "us"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "ioRead",
        "pointId": "platform.build.process-sample"
      },
      {
        "field": "ioRead",
        "pointId": "platform.build.process-start"
      }
    ],
    "capability": "D14",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "ioRead",
    "pointIds": [
      "platform.build.process-sample",
      "platform.build.process-start"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D14"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "ioWrite",
        "pointId": "platform.build.process-sample"
      },
      {
        "field": "ioWrite",
        "pointId": "platform.build.process-start"
      }
    ],
    "capability": "D14",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "ioWrite",
    "pointIds": [
      "platform.build.process-sample",
      "platform.build.process-start"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D14"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "Explicit measurement status/missingReason identifies platform or trigger availability.",
    "capability": "D14",
    "eventRequired": false,
    "name": "sampleInterval",
    "pointIds": [
      "platform.build.process-sample",
      "platform.build.process-start"
    ],
    "required": false,
    "sourceCapabilities": [
      "D14"
    ],
    "unit": "ms"
  },
  {
    "aliases": [
      "workingSetBytes"
    ],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "workingSet",
        "pointId": "platform.build.process-sample"
      },
      {
        "field": "workingSet",
        "pointId": "platform.build.process-start"
      }
    ],
    "capability": "D14",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "workingSet",
    "pointIds": [
      "platform.build.process-sample",
      "platform.build.process-start"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D14"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "Explicit measurement status/missingReason identifies platform or trigger availability.",
    "capability": "D14",
    "eventRequired": false,
    "name": "osStartTime",
    "pointIds": [
      "platform.build.spawn"
    ],
    "required": false,
    "sourceCapabilities": [
      "D14"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "observerCpu",
        "pointId": "platform.mobile.cost"
      }
    ],
    "capability": "D15",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "observerCpu",
    "pointIds": [
      "platform.mobile.cost"
    ],
    "policyReason": "no-isolated-whole-observer-chain-cpu",
    "policyStatus": "deprecated-replaced",
    "replacementRefs": [
      "D15:componentCpu"
    ],
    "reportExpectation": true,
    "required": false,
    "sourceCapabilities": [
      "D15"
    ],
    "unit": "us"
  },
  {
    "aliases": [],
    "applicableWhen": "Explicit measurement status/missingReason identifies platform or trigger availability.",
    "capability": "D15",
    "eventRequired": false,
    "name": "observerWork",
    "pointIds": [
      "platform.mobile.cost"
    ],
    "required": false,
    "sourceCapabilities": [
      "D15"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "frames",
        "pointId": "platform.mobile.sample"
      }
    ],
    "capability": "D13",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "frames",
    "pointIds": [
      "platform.mobile.sample"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D13"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "javaHeapBytes",
        "pointId": "platform.mobile.sample"
      }
    ],
    "capability": "D13",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "javaHeapBytes",
    "pointIds": [
      "platform.mobile.sample"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D13"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "jsHeapBytes",
        "pointId": "platform.mobile.sample"
      }
    ],
    "capability": "D13",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "jsHeapBytes",
    "pointIds": [
      "platform.mobile.sample"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D13"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "jsTimerGap",
        "pointId": "platform.mobile.sample"
      }
    ],
    "capability": "D13",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "jsTimerGap",
    "pointIds": [
      "platform.mobile.sample"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D13"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "maxFrameIntervalMs",
        "pointId": "platform.mobile.sample"
      }
    ],
    "capability": "D13",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "maxFrameIntervalMs",
    "pointIds": [
      "platform.mobile.sample"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D13"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "Explicit measurement status/missingReason identifies platform or trigger availability.",
    "capability": "D13",
    "eventRequired": false,
    "name": "memoryWarnings",
    "pointIds": [
      "platform.mobile.sample"
    ],
    "required": false,
    "sourceCapabilities": [
      "D13"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "nativeHeapBytes",
        "pointId": "platform.mobile.sample"
      }
    ],
    "capability": "D13",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "nativeHeapBytes",
    "pointIds": [
      "platform.mobile.sample"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D13"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "Explicit measurement status/missingReason identifies platform or trigger availability.",
    "capability": "D13",
    "eventRequired": false,
    "name": "pssBytes",
    "pointIds": [
      "platform.mobile.sample"
    ],
    "required": false,
    "sourceCapabilities": [
      "D13"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "refreshHz",
        "pointId": "platform.mobile.sample"
      }
    ],
    "capability": "D13",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "refreshHz",
    "pointIds": [
      "platform.mobile.sample"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D13"
    ],
    "unit": "hz"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "residentBytes",
        "pointId": "platform.mobile.sample"
      }
    ],
    "capability": "D13",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "residentBytes",
    "pointIds": [
      "platform.mobile.sample"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D13"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "Explicit measurement status/missingReason identifies platform or trigger availability.",
    "capability": "D13",
    "eventRequired": false,
    "name": "sampleInterval",
    "pointIds": [
      "platform.mobile.sample"
    ],
    "required": false,
    "sourceCapabilities": [
      "D13"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "threads",
        "pointId": "platform.mobile.sample"
      }
    ],
    "capability": "D13",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "threads",
    "pointIds": [
      "platform.mobile.sample"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D13"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "moduleSourceBytes",
        "pointId": "platform.vite.stages"
      }
    ],
    "capability": "D14",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "moduleSourceBytes",
    "pointIds": [
      "platform.vite.stages"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D14"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "modules",
        "pointId": "platform.vite.stages"
      }
    ],
    "capability": "D14",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "modules",
    "pointIds": [
      "platform.vite.stages"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D14"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [],
    "capability": "D03",
    "eventRequired": false,
    "expectationStatus": "legacy-expectation-no-current-point",
    "name": "inputDelay",
    "pointIds": [],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D03"
    ],
    "unit": "ms"
  },
  {
    "aliases": [
      "cpuDeltaMs"
    ],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "cpuDeltaMs",
        "pointId": "desktop-resource.external-process"
      },
      {
        "field": "cpuDelta",
        "pointId": "desktop-resource.sample"
      }
    ],
    "capability": "D04",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "cpuDelta",
    "pointIds": [
      "desktop-resource.external-process",
      "desktop-resource.sample"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D04",
      "D01"
    ],
    "unit": "ms"
  },
  {
    "aliases": [
      "wallIntervalMs"
    ],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "wallIntervalMs",
        "pointId": "desktop-resource.external-process"
      },
      {
        "field": "cpuWallInterval",
        "pointId": "desktop-resource.sample"
      }
    ],
    "capability": "D04",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "cpuWallInterval",
    "pointIds": [
      "desktop-resource.external-process",
      "desktop-resource.sample"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D04",
      "D01"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "cpuPercentOneCore",
        "pointId": "desktop-resource.sample"
      }
    ],
    "capability": "D04",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "cpuPercentOneCore",
    "pointIds": [
      "desktop-resource.sample"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D04",
      "D01"
    ],
    "unit": "percent-one-core"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [],
    "capability": "D04",
    "eventRequired": false,
    "expectationStatus": "legacy-expectation-no-current-point",
    "name": "setterCount",
    "pointIds": [],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D04"
    ],
    "unit": "count"
  },
  {
    "aliases": [
      "workerExecution"
    ],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "workerExecution",
        "pointId": "desktop-db.stages"
      }
    ],
    "capability": "D05",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "execution",
    "pointIds": [
      "desktop-db.stages"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D05"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [],
    "capability": "D06",
    "eventRequired": false,
    "expectationStatus": "legacy-expectation-no-current-point",
    "name": "backoff",
    "pointIds": [],
    "policyReason": "actual-retry-wait-endpoints-not-exposed",
    "policyStatus": "optional-deferred",
    "replacementRefs": [],
    "reportExpectation": true,
    "required": false,
    "sourceCapabilities": [
      "D06"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [],
    "capability": "D07",
    "eventRequired": false,
    "expectationStatus": "legacy-expectation-no-current-point",
    "name": "queueDepth",
    "pointIds": [],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D07"
    ],
    "unit": "count"
  },
  {
    "aliases": [
      "utf8Bytes"
    ],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [
      {
        "field": "utf8Bytes",
        "pointId": "engine-pi-request-segment"
      },
      {
        "field": "utf8Bytes",
        "pointId": "engine-prompt-source"
      },
      {
        "field": "utf8Bytes",
        "pointId": "engine-request-prompt-segment"
      }
    ],
    "capability": "D09",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "name": "segmentBytes",
    "pointIds": [
      "engine-pi-request-segment",
      "engine-prompt-source",
      "engine-request-prompt-segment"
    ],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D09"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [],
    "capability": "D10",
    "eventRequired": false,
    "expectationStatus": "legacy-expectation-no-current-point",
    "name": "duration",
    "pointIds": [],
    "policyReason": "provider-internal-reasoning-duration-not-exposed",
    "policyStatus": "optional-deferred",
    "replacementRefs": [],
    "reportExpectation": true,
    "required": false,
    "sourceCapabilities": [
      "D10"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [],
    "capability": "D11",
    "eventRequired": false,
    "expectationStatus": "legacy-expectation-no-current-point",
    "name": "chunkCount",
    "pointIds": [],
    "reportExpectation": true,
    "required": true,
    "sourceCapabilities": [
      "D11"
    ],
    "unit": "count"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [],
    "capability": "D15",
    "eventRequired": false,
    "expectationStatus": "legacy-expectation-no-current-point",
    "name": "observerBytes",
    "pointIds": [],
    "policyReason": "no-additive-whole-observer-byte-boundary",
    "policyStatus": "deprecated-replaced",
    "replacementRefs": [
      "D15:stageBytes"
    ],
    "reportExpectation": true,
    "required": false,
    "sourceCapabilities": [
      "D15"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "collector/platform exposes this measurement; runtime receipt decides applicability",
    "bindings": [],
    "capability": "D15",
    "eventRequired": false,
    "expectationStatus": "legacy-expectation-no-current-point",
    "name": "sampleInterval",
    "pointIds": [],
    "policyReason": "no-global-sampler-cadence",
    "policyStatus": "deprecated-replaced",
    "replacementRefs": [
      "D15:samplerActualIntervals"
    ],
    "reportExpectation": true,
    "required": false,
    "sourceCapabilities": [
      "D15"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "Trusted collector manifest enabled=true; explicit disabled/not-requested is not applicable; unsupported-field is explicit unavailable endpoint.",
    "bindings": [
      {
        "field": "embedderHeapUsedSize",
        "pointId": "desktop-renderer.heap-probe"
      }
    ],
    "capability": "D01",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "explicitBindings": [
      {
        "field": "embedderHeapUsedSize",
        "pointId": "desktop-renderer.heap-probe"
      }
    ],
    "metricGroup": "target-isolate-cppheap",
    "name": "targetIsolateCppHeapBytes",
    "pointIds": [
      "desktop-renderer.heap-probe"
    ],
    "policyStatus": "active",
    "policyVersion": "metric-policy-v2-20261201",
    "reportContract": "target-isolate-cppheap-v1",
    "reportExpectation": true,
    "required": true,
    "scope": "Target renderer isolate CppHeap brief used bytes, not all renderer Blink/Oilpan. Each enabled capture window and valid target identity.",
    "sourceCapabilities": [
      "D01"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "D05 transport exercised/expected in this run; each direction separate.",
    "bindings": [
      {
        "field": "postMessageSyncMs",
        "pointId": "desktop-db.encode"
      }
    ],
    "capability": "D05",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "explicitBindings": [
      {
        "field": "postMessageSyncMs",
        "pointId": "desktop-db.encode"
      }
    ],
    "metricGroup": "postmessage-sync",
    "name": "postMessageRequestSyncMs",
    "pointIds": [
      "desktop-db.encode"
    ],
    "policyStatus": "active",
    "policyVersion": "metric-policy-v2-20261201",
    "reportContract": "postmessage-request-v1",
    "reportExpectation": true,
    "required": true,
    "scope": "Actual synchronous MessagePort.postMessage request call including clone/enqueue, excluding envelope construction; never pure encoder time.",
    "sourceCapabilities": [
      "D05"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "D05 transport exercised/expected in this run; each direction separate.",
    "bindings": [
      {
        "field": "postMessageSyncMs",
        "pointId": "desktop-db.encode"
      }
    ],
    "capability": "D05",
    "eventRequired": false,
    "expectationStatus": "bound-to-catalog",
    "explicitBindings": [
      {
        "field": "postMessageSyncMs",
        "pointId": "desktop-db.encode"
      }
    ],
    "metricGroup": "postmessage-sync",
    "name": "postMessageResponseSyncMs",
    "pointIds": [
      "desktop-db.encode"
    ],
    "policyStatus": "active",
    "policyVersion": "metric-policy-v2-20261201",
    "reportContract": "postmessage-response-v1",
    "reportExpectation": true,
    "required": true,
    "scope": "Actual synchronous MessagePort.postMessage response call including clone/enqueue, excluding envelope construction; never pure encoder time.",
    "sourceCapabilities": [
      "D05"
    ],
    "unit": "ms"
  },
  {
    "aliases": [],
    "applicableWhen": "Scanner always; recorder only actual desktop collector; platform observer when that producer ran; report output requires verified sidecar.",
    "bindings": [],
    "capability": "D15",
    "eventRequired": false,
    "expectationStatus": "bound-to-component-ledger",
    "ledgerSelector": "component-cpu-v1",
    "metricGroup": "component-cpu",
    "name": "componentCpu",
    "pointIds": [],
    "policyStatus": "active",
    "policyVersion": "metric-policy-v2-20261201",
    "reportExpectation": true,
    "required": true,
    "scope": "Dedicated recorder process user/system CPU per unique sink; scanner and render/write shared-process interval CPU separately. No whole-chain total.",
    "sourceCapabilities": [
      "D15"
    ],
    "unit": "us"
  },
  {
    "aliases": [],
    "applicableWhen": "Scanner always; recorder/export for actual desktop collector; platform producer when run; report output requires verified sidecar.",
    "bindings": [],
    "capability": "D15",
    "eventRequired": false,
    "expectationStatus": "bound-to-component-ledger",
    "ledgerSelector": "stage-bytes-v1",
    "metricGroup": "stage-bytes",
    "name": "stageBytes",
    "pointIds": [],
    "policyStatus": "active",
    "policyVersion": "metric-policy-v2-20261201",
    "reportExpectation": true,
    "required": true,
    "scope": "Logical bytes separately by recorder ingress/write/retained/evicted, export read/write, scanner IO stage, report output. Never add stages.",
    "sourceCapabilities": [
      "D15"
    ],
    "unit": "bytes"
  },
  {
    "aliases": [],
    "applicableWhen": "Only observed sampler families and scopes; explicit zero opportunities not-applicable, unknown applicability remains missing.",
    "bindings": [],
    "capability": "D15",
    "eventRequired": false,
    "expectationStatus": "bound-to-component-ledger",
    "ledgerSelector": "sampler-intervals-v1",
    "metricGroup": "sampler-intervals",
    "name": "samplerActualIntervals",
    "pointIds": [],
    "policyStatus": "active",
    "policyVersion": "metric-policy-v2-20261201",
    "reportExpectation": true,
    "required": true,
    "scope": "Actual successive observations per sampler, producer, subject, clock, sink and capture window. First sample null is not configured cadence.",
    "sourceCapabilities": [
      "D15"
    ],
    "unit": "ms"
  }
];
