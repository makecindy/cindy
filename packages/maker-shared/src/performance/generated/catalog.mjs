// Generated. Edit catalog/*.json.
export const performanceCatalog = [
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "scope": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "isolated-production-recorder"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "state": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "completed"
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D15",
    "description": "Collection-only control.complete; retained measurements are not performance verdicts.",
    "essential": true,
    "id": "control.complete",
    "lifecycle": {
      "introduced": "collection-sdk-v1"
    },
    "measurements": {},
    "module": "control.recorder",
    "names": [
      "control.complete"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux",
      "ios",
      "android"
    ],
    "producers": [
      {
        "file": "apps/desktop/scripts/performance-benchmark/collection-control.mjs",
        "mode": "adapter",
        "rationale": "Bounded controlled production child script embedded in a template; no user-supplied event names.",
        "symbol": "collectionControl"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/scripts/performance-benchmark/collection-observations.test.mjs"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "controlledNativeBytes": {
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D01",
    "description": "Collection-only control.memory; retained measurements are not performance verdicts.",
    "essential": true,
    "id": "control.memory",
    "lifecycle": {
      "introduced": "collection-sdk-v1"
    },
    "measurements": {
      "externalBytes": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "rssBytes": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      }
    },
    "module": "control.recorder",
    "names": [
      "control.memory"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux",
      "ios",
      "android"
    ],
    "producers": [
      {
        "file": "apps/desktop/scripts/performance-benchmark/collection-control.mjs",
        "mode": "adapter",
        "rationale": "Bounded controlled production child script embedded in a template; no user-supplied event names.",
        "symbol": "collectionControl"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/scripts/performance-benchmark/collection-observations.test.mjs"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "configuredTtlMs": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "kind": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "claude",
          "codex",
          "pi"
        ]
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "osStartTime": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ownerReference": {
        "maxLength": 256,
        "missing": "HMAC of internal owner identifier or null; no raw session ID",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "pid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "retentionReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "not-configured"
        ]
      },
      "role": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "control-plane-service",
          "task-host"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D02",
    "description": "Desktop agent.process.attach collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": true,
    "id": "desktop-agent.process.attach",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "desktop.lifecycle",
    "names": [
      "agent.process.attach"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/process-monitor/codex-process-registry.ts",
        "mode": "literal",
        "symbol": "observeCollection"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "kind": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "claude",
          "codex",
          "pi"
        ]
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "pid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "reason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "abnormal-exit",
          "absent-from-app-metrics",
          "absent-from-parent-subtree-exit-or-reparent",
          "before-quit",
          "clean-exit",
          "crashed",
          "external-os-adapter-windows-only",
          "integrity-failure",
          "killed",
          "launch-failed",
          "memory-eviction",
          "negative-cpu-delta",
          "normal",
          "oom",
          "os-query-failed",
          "os-response-invalid",
          "other",
          "parent-disconnect",
          "registration-disposed-not-os-exit",
          "render-process-gone:abnormal-exit",
          "render-process-gone:clean-exit",
          "render-process-gone:crashed",
          "render-process-gone:integrity-failure",
          "render-process-gone:killed",
          "render-process-gone:launch-failed",
          "render-process-gone:memory-eviction",
          "render-process-gone:oom",
          "signal:SIGBREAK",
          "signal:SIGHUP",
          "signal:SIGINT",
          "signal:SIGKILL",
          "signal:SIGQUIT",
          "signal:SIGTERM",
          "uncaughtException"
        ]
      },
      "role": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "control-plane-service",
          "task-host"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D02",
    "description": "Desktop agent.process.release collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": true,
    "id": "desktop-agent.process.release",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "desktop.lifecycle",
    "names": [
      "agent.process.release"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/process-monitor/codex-process-registry.ts",
        "mode": "literal",
        "symbol": "observeCollection"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D15",
    "description": "Desktop collection.scene-boundary collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": true,
    "id": "desktop-collection.scene-boundary",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "desktop.integrity",
    "names": [
      "collection.scene-boundary"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/performance-trace/collection-desktop.ts",
        "mode": "literal",
        "symbol": "observeCollection"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "buffered": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "bufferedDropped": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "buildId": {
        "maxLength": 256,
        "missing": "host-controlled sanitized build identity; absent when unavailable",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "heartbeatIntervalMs": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "maxAgeMs": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "maxBytes": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "mode": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "continuous"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "packageIncluded": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "pid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "resourceIntervalMs": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "slots": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D15",
    "description": "Desktop collection.start collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": true,
    "id": "desktop-collection.start",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "desktop.integrity",
    "names": [
      "collection.start"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/performance-trace/collection-desktop.ts",
        "mode": "literal",
        "symbol": "observeCollection"
      },
      {
        "file": "apps/desktop/src/main/performance-trace/collection-context.ts",
        "mode": "adapter",
        "rationale": "Strict shared SDK validates the exact catalogue name before this common host envelope factory. Only explicit test/custom setCollectionSink opt-in can accept unregistered names.",
        "symbol": "observeCollectionLazy"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "rendererDrained": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D02",
    "description": "Desktop collection.stop collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": true,
    "id": "desktop-collection.stop",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "desktop.integrity",
    "names": [
      "collection.stop"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/performance-trace/collection-desktop.ts",
        "mode": "literal",
        "symbol": "observeCollection"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D15",
    "description": "Desktop collector.heartbeat collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": true,
    "id": "desktop-collector.heartbeat",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "actualInterval": {
        "missing": "first-heartbeat-or-clock-error",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "cpuSystemUs": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "us"
      },
      "cpuUserUs": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "us"
      },
      "dropped": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "evictedBytes": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "lastSyncMs": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "lastWriteMs": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "mainSilenceMs": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "parentDropped": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "parentInvalid": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "parentPending": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "rssBytes": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "sdkDisabled": {
        "missing": "not-emitted-by-pre-SDK-recorder",
        "nullable": false,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "sdkInvalid": {
        "missing": "not-emitted-by-pre-SDK-recorder",
        "nullable": false,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "sdkUnknown": {
        "missing": "not-emitted-by-pre-SDK-recorder",
        "nullable": false,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "writes": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "writtenBytes": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      }
    },
    "module": "desktop.integrity",
    "names": [
      "collector.heartbeat"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/performance-trace/collection-recorder.ts",
        "mode": "native-boundary",
        "rationale": "Finite own calls inside exported RECORDER_SOURCE script; executed in isolated UtilityProcess.",
        "symbol": "own"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "reason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "abnormal-exit",
          "absent-from-app-metrics",
          "absent-from-parent-subtree-exit-or-reparent",
          "before-quit",
          "clean-exit",
          "crashed",
          "external-os-adapter-windows-only",
          "integrity-failure",
          "killed",
          "launch-failed",
          "memory-eviction",
          "negative-cpu-delta",
          "normal",
          "oom",
          "os-query-failed",
          "os-response-invalid",
          "other",
          "parent-disconnect",
          "registration-disposed-not-os-exit",
          "render-process-gone:abnormal-exit",
          "render-process-gone:clean-exit",
          "render-process-gone:crashed",
          "render-process-gone:integrity-failure",
          "render-process-gone:killed",
          "render-process-gone:launch-failed",
          "render-process-gone:memory-eviction",
          "render-process-gone:oom",
          "signal:SIGBREAK",
          "signal:SIGHUP",
          "signal:SIGINT",
          "signal:SIGKILL",
          "signal:SIGQUIT",
          "signal:SIGTERM",
          "uncaughtException"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "status": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "invalid",
          "unavailable",
          "unsupported"
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D15",
    "description": "Desktop collector.os-capability collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": true,
    "id": "desktop-collector.os-capability",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "desktop.integrity",
    "names": [
      "collector.os-capability"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/performance-trace/collection-recorder.ts",
        "mode": "native-boundary",
        "rationale": "Finite own calls inside exported RECORDER_SOURCE script; executed in isolated UtilityProcess.",
        "symbol": "own"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "code": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "os-error"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "reason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "abnormal-exit",
          "absent-from-app-metrics",
          "absent-from-parent-subtree-exit-or-reparent",
          "before-quit",
          "clean-exit",
          "crashed",
          "external-os-adapter-windows-only",
          "integrity-failure",
          "killed",
          "launch-failed",
          "memory-eviction",
          "negative-cpu-delta",
          "normal",
          "oom",
          "os-query-failed",
          "os-response-invalid",
          "other",
          "parent-disconnect",
          "registration-disposed-not-os-exit",
          "render-process-gone:abnormal-exit",
          "render-process-gone:clean-exit",
          "render-process-gone:crashed",
          "render-process-gone:integrity-failure",
          "render-process-gone:killed",
          "render-process-gone:launch-failed",
          "render-process-gone:memory-eviction",
          "render-process-gone:oom",
          "signal:SIGBREAK",
          "signal:SIGHUP",
          "signal:SIGINT",
          "signal:SIGKILL",
          "signal:SIGQUIT",
          "signal:SIGTERM",
          "uncaughtException"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "status": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "invalid",
          "unavailable",
          "unsupported"
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D15",
    "description": "Desktop collector.os-sample-failed collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": true,
    "id": "desktop-collector.os-sample-failed",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "desktop.integrity",
    "names": [
      "collector.os-sample-failed"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/performance-trace/collection-recorder.ts",
        "mode": "native-boundary",
        "rationale": "Finite own calls inside exported RECORDER_SOURCE script; executed in isolated UtilityProcess.",
        "symbol": "own"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "buffered": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": false,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "bufferedDropped": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": false,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "failed": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D15",
    "description": "Desktop collector.queue collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": true,
    "id": "desktop-collector.queue",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "dropped": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "invalid": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "pending": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "desktop.integrity",
    "names": [
      "collector.queue"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/performance-trace/collection-desktop.ts",
        "mode": "literal",
        "symbol": "observeCollection"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts",
      "apps/desktop/src/main/performance-trace/__tests__/collectionSdk.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "reason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "abnormal-exit",
          "absent-from-app-metrics",
          "absent-from-parent-subtree-exit-or-reparent",
          "before-quit",
          "clean-exit",
          "crashed",
          "external-os-adapter-windows-only",
          "integrity-failure",
          "killed",
          "launch-failed",
          "memory-eviction",
          "negative-cpu-delta",
          "normal",
          "oom",
          "os-query-failed",
          "os-response-invalid",
          "other",
          "parent-disconnect",
          "registration-disposed-not-os-exit",
          "render-process-gone:abnormal-exit",
          "render-process-gone:clean-exit",
          "render-process-gone:crashed",
          "render-process-gone:integrity-failure",
          "render-process-gone:killed",
          "render-process-gone:launch-failed",
          "render-process-gone:memory-eviction",
          "render-process-gone:oom",
          "signal:SIGBREAK",
          "signal:SIGHUP",
          "signal:SIGINT",
          "signal:SIGKILL",
          "signal:SIGQUIT",
          "signal:SIGTERM",
          "uncaughtException"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D15",
    "description": "Desktop collector.stop collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": true,
    "id": "desktop-collector.stop",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "dropped": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "evictedBytes": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "parentDropped": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "parentInvalid": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "writes": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "writtenBytes": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      }
    },
    "module": "desktop.integrity",
    "names": [
      "collector.stop"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/performance-trace/collection-recorder.ts",
        "mode": "native-boundary",
        "rationale": "Finite own calls inside exported RECORDER_SOURCE script; executed in isolated UtilityProcess.",
        "symbol": "own"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "animation": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "boundary": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "accepted-exact-query-result-not-dom-commit",
          "exact-result-row-visible-layout-not-physical-display",
          "ipc-invoke-roundtrip-not-one-way-delivery",
          "postMessage-sync-serialization-and-enqueue-not-pure-encode",
          "whole-worker-operation-not-sql-only"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "composing": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "hidden": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "identityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-correlated-identity"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "messageFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "physicalDisplay": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "pid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "rangeUnit": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "utf16-code-units"
        ]
      },
      "sequenceReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "renderer-did-not-supply-sequence"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sessionFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "streamIdentityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-validated-ingress-identity"
        ]
      },
      "terminal": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "wholeDocument": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowScopeReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "legacy-producer-no-window",
          "unknown-or-unregistered-window"
        ]
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D05",
    "description": "Desktop db.delivery collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-db.delivery",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "batchCount": {
        "aliases": [
          "batchCount"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "count": {
        "aliases": [
          "count"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "durationMs": {
        "aliases": [
          "durationMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "latestAgeMs": {
        "aliases": [
          "latestAgeMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "limit": {
        "aliases": [
          "limit"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "rangeEnd": {
        "aliases": [
          "rangeEnd"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "rangeStart": {
        "aliases": [
          "rangeStart"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "render": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "size": {
        "aliases": [
          "size"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "version": {
        "aliases": [
          "version"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "desktop.database",
    "names": [
      "db.delivery"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/renderer/lib/continuousCollection.ts",
        "mode": "literal",
        "symbol": "record"
      },
      {
        "file": "apps/desktop/src/main/performance-trace/collection-renderer.ts",
        "mode": "adapter",
        "rationale": "Nested emit closure in recordRendererCollection; event name must be a key of generated rendererPerformanceCatalog before this SDK emission. The renderer projection is the finite name authority.",
        "symbol": "emit"
      }
    ],
    "renderer": true,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/localDb/client/__tests__/rpcTiming.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "boundary": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "accepted-exact-query-result-not-dom-commit",
          "exact-result-row-visible-layout-not-physical-display",
          "ipc-invoke-roundtrip-not-one-way-delivery",
          "postMessage-sync-serialization-and-enqueue-not-pure-encode",
          "whole-worker-operation-not-sql-only"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "direction": {
        "maxLength": 16,
        "missing": "legacy-response-receipts-may-omit-direction",
        "nullable": false,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "request",
          "response"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "workerClockDomain": {
        "maxLength": 256,
        "missing": "worker instance and performance origin; absent when unavailable",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D05",
    "description": "Desktop db.encode collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-db.encode",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "postMessageSyncMs": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "structuredCloneAndEnqueue": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "desktop.database",
    "names": [
      "db.encode"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/localDb/client/WorkerThreadTransport.ts",
        "mode": "literal",
        "symbol": "observeCollection"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/localDb/client/__tests__/rpcTiming.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "cursor": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "fingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "logicalOperationId": {
        "maxLength": 256,
        "missing": "preload counter or random main logical operation ID; absent when unavailable",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "logicalOperationStatus": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "caller-has-no-logical-context",
          "named-query"
        ]
      },
      "logicalQuery": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "collection-control.synthetic-page",
          "messages.around",
          "messages.around-client-id",
          "messages.list",
          "messages.view",
          "messages.work-details"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "queryName": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "closeDb",
          "exec",
          "other",
          "query",
          "queryOne",
          "rawAll",
          "rawGet",
          "run",
          "tx",
          "worktreeReferences"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "snapshotVersion": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D05",
    "description": "Desktop db.enqueue collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-db.enqueue",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "desktop.database",
    "names": [
      "db.enqueue"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/localDb/client/WorkerThreadTransport.ts",
        "mode": "literal",
        "symbol": "observeCollection"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/localDb/client/__tests__/rpcTiming.test.ts",
      "apps/desktop/scripts/performance-benchmark/collection-database-control.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "cursor": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "logicalOperationId": {
        "maxLength": 256,
        "missing": "preload counter or random main logical operation ID; absent when unavailable",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "logicalQuery": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "collection-control.synthetic-page",
          "messages.around",
          "messages.around-client-id",
          "messages.list",
          "messages.view",
          "messages.work-details"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "outcome": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "completed",
          "end",
          "error",
          "failed"
        ]
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "snapshotReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "existing-query-does-not-return-snapshot"
        ]
      },
      "snapshotVersion": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D05",
    "description": "Desktop db.logical.complete collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-db.logical.complete",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "executionAndQueue": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "desktop.database",
    "names": [
      "db.logical.complete"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/localDb/collection.ts",
        "mode": "literal",
        "symbol": "observeCollection"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/localDb/client/__tests__/rpcTiming.test.ts",
      "apps/desktop/scripts/performance-benchmark/collection-database-control.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "cursor": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "cursorReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "first-page-or-no-cursor"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "logicalOperationId": {
        "maxLength": 256,
        "missing": "preload counter or random main logical operation ID; absent when unavailable",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "logicalQuery": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "collection-control.synthetic-page",
          "messages.around",
          "messages.around-client-id",
          "messages.list",
          "messages.view",
          "messages.work-details"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "snapshotVersion": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D05",
    "description": "Desktop db.logical.start collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-db.logical.start",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "desktop.database",
    "names": [
      "db.logical.start"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/localDb/collection.ts",
        "mode": "literal",
        "symbol": "observeCollection"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/localDb/client/__tests__/rpcTiming.test.ts",
      "apps/desktop/scripts/performance-benchmark/collection-database-control.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "animation": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "boundary": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "accepted-exact-query-result-not-dom-commit",
          "exact-result-row-visible-layout-not-physical-display",
          "ipc-invoke-roundtrip-not-one-way-delivery",
          "postMessage-sync-serialization-and-enqueue-not-pure-encode",
          "whole-worker-operation-not-sql-only"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "composing": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "hidden": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "identityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-correlated-identity"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "messageFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "physicalDisplay": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "pid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "rangeUnit": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "utf16-code-units"
        ]
      },
      "sequenceReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "renderer-did-not-supply-sequence"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sessionFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "streamIdentityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-validated-ingress-identity"
        ]
      },
      "terminal": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "wholeDocument": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowScopeReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "legacy-producer-no-window",
          "unknown-or-unregistered-window"
        ]
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D05",
    "description": "Desktop db.render-proxy collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-db.render-proxy",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "batchCount": {
        "aliases": [
          "batchCount"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "count": {
        "aliases": [
          "count"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "durationMs": {
        "aliases": [
          "durationMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "latestAgeMs": {
        "aliases": [
          "latestAgeMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "limit": {
        "aliases": [
          "limit"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "rangeEnd": {
        "aliases": [
          "rangeEnd"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "rangeStart": {
        "aliases": [
          "rangeStart"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "size": {
        "aliases": [
          "size"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "version": {
        "aliases": [
          "version"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "desktop.database",
    "names": [
      "db.render-proxy"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/renderer/lib/continuousCollection.ts",
        "mode": "literal",
        "symbol": "recordContinuousCollection"
      },
      {
        "file": "apps/desktop/src/main/performance-trace/collection-renderer.ts",
        "mode": "adapter",
        "rationale": "Nested emit closure in recordRendererCollection; event name must be a key of generated rendererPerformanceCatalog before this SDK emission. The renderer projection is the finite name authority.",
        "symbol": "emit"
      }
    ],
    "renderer": true,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/localDb/client/__tests__/rpcTiming.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "animation": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "boundary": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "accepted-exact-query-result-not-dom-commit",
          "exact-result-row-visible-layout-not-physical-display",
          "ipc-invoke-roundtrip-not-one-way-delivery",
          "postMessage-sync-serialization-and-enqueue-not-pure-encode",
          "whole-worker-operation-not-sql-only"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "composing": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "hidden": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "identityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-correlated-identity"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "messageFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "physicalDisplay": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "pid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "rangeUnit": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "utf16-code-units"
        ]
      },
      "sequenceReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "renderer-did-not-supply-sequence"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sessionFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "streamIdentityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-validated-ingress-identity"
        ]
      },
      "terminal": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "wholeDocument": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowScopeReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "legacy-producer-no-window",
          "unknown-or-unregistered-window"
        ]
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D05",
    "description": "Desktop db.result-accepted collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-db.result-accepted",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "batchCount": {
        "aliases": [
          "batchCount"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "count": {
        "aliases": [
          "count"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "durationMs": {
        "aliases": [
          "durationMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "latestAgeMs": {
        "aliases": [
          "latestAgeMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "limit": {
        "aliases": [
          "limit"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "rangeEnd": {
        "aliases": [
          "rangeEnd"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "rangeStart": {
        "aliases": [
          "rangeStart"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "size": {
        "aliases": [
          "size"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "version": {
        "aliases": [
          "version"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "desktop.database",
    "names": [
      "db.result-accepted"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/renderer/lib/continuousCollection.ts",
        "mode": "literal",
        "symbol": "recordContinuousCollection"
      },
      {
        "file": "apps/desktop/src/main/performance-trace/collection-renderer.ts",
        "mode": "adapter",
        "rationale": "Nested emit closure in recordRendererCollection; event name must be a key of generated rendererPerformanceCatalog before this SDK emission. The renderer projection is the finite name authority.",
        "symbol": "emit"
      }
    ],
    "renderer": true,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/localDb/client/__tests__/rpcTiming.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "logicalOperationId": {
        "maxLength": 256,
        "missing": "preload counter or random main logical operation ID; absent when unavailable",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "outcome": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "completed",
          "end",
          "error",
          "failed"
        ]
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "snapshotVersion": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D05",
    "description": "Desktop db.settled collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-db.settled",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "bytes": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "rows": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "scannedRows": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "total": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "desktop.database",
    "names": [
      "db.settled"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/localDb/client/WorkerThreadTransport.ts",
        "mode": "literal",
        "symbol": "observeCollection"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/localDb/client/__tests__/rpcTiming.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "boundary": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "accepted-exact-query-result-not-dom-commit",
          "exact-result-row-visible-layout-not-physical-display",
          "ipc-invoke-roundtrip-not-one-way-delivery",
          "postMessage-sync-serialization-and-enqueue-not-pure-encode",
          "whole-worker-operation-not-sql-only",
          "worker-response-ready-to-main-receive-includes-clone-and-scheduling"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "workerFinishedEpochMs": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "workerStartedEpochMs": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D05",
    "description": "Desktop db.stages collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-db.stages",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "delivery": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "encode": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "queue": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "workerExecution": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "workerWait": {
        "missing": "same-process-monotonic-dispatch-to-worker-entry-unavailable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "desktop.database",
    "names": [
      "db.stages"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/localDb/client/WorkerThreadTransport.ts",
        "mode": "literal",
        "symbol": "observeCollection"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/localDb/client/__tests__/rpcTiming.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "exitCode": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "reason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "abnormal-exit",
          "absent-from-app-metrics",
          "absent-from-parent-subtree-exit-or-reparent",
          "before-quit",
          "clean-exit",
          "crashed",
          "external-os-adapter-windows-only",
          "integrity-failure",
          "killed",
          "launch-failed",
          "memory-eviction",
          "negative-cpu-delta",
          "normal",
          "oom",
          "os-query-failed",
          "os-response-invalid",
          "other",
          "parent-disconnect",
          "registration-disposed-not-os-exit",
          "render-process-gone:abnormal-exit",
          "render-process-gone:clean-exit",
          "render-process-gone:crashed",
          "render-process-gone:integrity-failure",
          "render-process-gone:killed",
          "render-process-gone:launch-failed",
          "render-process-gone:memory-eviction",
          "render-process-gone:oom",
          "signal:SIGBREAK",
          "signal:SIGHUP",
          "signal:SIGINT",
          "signal:SIGKILL",
          "signal:SIGQUIT",
          "signal:SIGTERM",
          "uncaughtException"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "type": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "Browser",
          "GPU",
          "Network Service",
          "Utility",
          "Zygote",
          "Sandbox helper",
          "Pepper Plugin",
          "Pepper Plugin Broker",
          "other",
          "update",
          "open"
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D02",
    "description": "Desktop electron.child-exit collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": true,
    "id": "desktop-electron.child-exit",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "desktop.lifecycle",
    "names": [
      "electron.child-exit"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/performance-trace/collection-desktop.ts",
        "mode": "literal",
        "symbol": "observeCollection"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "animation": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "boundary": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "accepted-exact-query-result-not-dom-commit",
          "exact-result-row-visible-layout-not-physical-display",
          "ipc-invoke-roundtrip-not-one-way-delivery",
          "postMessage-sync-serialization-and-enqueue-not-pure-encode",
          "whole-worker-operation-not-sql-only"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "composing": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "hidden": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "identityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-correlated-identity"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "messageFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "physicalDisplay": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "pid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "rangeUnit": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "utf16-code-units"
        ]
      },
      "sequenceReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "renderer-did-not-supply-sequence"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sessionFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "streamIdentityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-validated-ingress-identity"
        ]
      },
      "terminal": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "wholeDocument": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowScopeReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "legacy-producer-no-window",
          "unknown-or-unregistered-window"
        ]
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D03",
    "description": "Desktop input.handler collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-input.handler",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "batchCount": {
        "aliases": [
          "batchCount"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "count": {
        "aliases": [
          "count"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "durationMs": {
        "aliases": [
          "durationMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "latestAgeMs": {
        "aliases": [
          "latestAgeMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "limit": {
        "aliases": [
          "limit"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "rangeEnd": {
        "aliases": [
          "rangeEnd"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "rangeStart": {
        "aliases": [
          "rangeStart"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "size": {
        "aliases": [
          "size"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "version": {
        "aliases": [
          "version"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "desktop.renderer",
    "names": [
      "input.handler"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/renderer/lib/continuousCollection.ts",
        "mode": "literal",
        "symbol": "record"
      },
      {
        "file": "apps/desktop/src/main/performance-trace/collection-renderer.ts",
        "mode": "adapter",
        "rationale": "Nested emit closure in recordRendererCollection; event name must be a key of generated rendererPerformanceCatalog before this SDK emission. The renderer projection is the finite name authority.",
        "symbol": "emit"
      }
    ],
    "renderer": true,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/renderer/lib/__tests__/continuousCollection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "boundary": {
        "maxLength": 256,
        "missing": "Boundary required.",
        "nullable": false,
        "privacy": "enum",
        "required": true,
        "type": "string",
        "values": [
          "coordinator-queue-mutation"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clientId": {
        "maxLength": 256,
        "missing": "Opaque input required.",
        "nullable": false,
        "privacy": "public",
        "required": true,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ownerSessionId": {
        "maxLength": 256,
        "missing": "Opaque owner required.",
        "nullable": false,
        "privacy": "public",
        "required": true,
        "type": "string"
      },
      "phase": {
        "maxLength": 256,
        "missing": "Actual mutation phase required.",
        "nullable": false,
        "privacy": "enum",
        "required": true,
        "type": "string",
        "values": [
          "enqueued",
          "dequeued"
        ]
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D12",
    "description": "Actual coordinator enqueue/dequeue boundaries for one opaque input and owner; no content and no queue-length inference.",
    "essential": false,
    "id": "desktop-input.queue",
    "lifecycle": {
      "introduced": "journey-observations-v1"
    },
    "measurements": {},
    "module": "desktop.legacy",
    "names": [
      "input.queue"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/performance-trace/collection-input-queue.ts",
        "mode": "literal",
        "symbol": "observeInputQueueTiming"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collectionSdk.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "animation": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "boundary": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "accepted-exact-query-result-not-dom-commit",
          "exact-result-row-visible-layout-not-physical-display",
          "ipc-invoke-roundtrip-not-one-way-delivery",
          "postMessage-sync-serialization-and-enqueue-not-pure-encode",
          "whole-worker-operation-not-sql-only"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "composing": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "hidden": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "identityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-correlated-identity"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "messageFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "physicalDisplay": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "pid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "rangeUnit": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "utf16-code-units"
        ]
      },
      "sequenceReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "renderer-did-not-supply-sequence"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sessionFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "streamIdentityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-validated-ingress-identity"
        ]
      },
      "terminal": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "wholeDocument": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowScopeReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "legacy-producer-no-window",
          "unknown-or-unregistered-window"
        ]
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D03",
    "description": "Desktop input.raf-proxy collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-input.raf-proxy",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "batchCount": {
        "aliases": [
          "batchCount"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "count": {
        "aliases": [
          "count"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "durationMs": {
        "aliases": [
          "durationMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "latestAgeMs": {
        "aliases": [
          "latestAgeMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "limit": {
        "aliases": [
          "limit"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "rangeEnd": {
        "aliases": [
          "rangeEnd"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "rangeStart": {
        "aliases": [
          "rangeStart"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "size": {
        "aliases": [
          "size"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "version": {
        "aliases": [
          "version"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "desktop.renderer",
    "names": [
      "input.raf-proxy"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/renderer/lib/continuousCollection.ts",
        "mode": "literal",
        "symbol": "record"
      },
      {
        "file": "apps/desktop/src/main/performance-trace/collection-renderer.ts",
        "mode": "adapter",
        "rationale": "Nested emit closure in recordRendererCollection; event name must be a key of generated rendererPerformanceCatalog before this SDK emission. The renderer projection is the finite name authority.",
        "symbol": "emit"
      }
    ],
    "renderer": true,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/renderer/lib/__tests__/continuousCollection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D03",
    "description": "Desktop main.event-loop collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-main.event-loop",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "delay": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "desktop.main-loop",
    "names": [
      "main.event-loop"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/process-monitor/continuous-collection.ts",
        "mode": "literal",
        "symbol": "observeCollection"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "flags": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "injected": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "phase": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D03",
    "description": "Desktop main.gc collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-main.gc",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "pause": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "desktop.main-loop",
    "names": [
      "main.gc"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/process-monitor/continuous-collection.ts",
        "mode": "literal",
        "symbol": "observeCollection"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "reason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "abnormal-exit",
          "absent-from-app-metrics",
          "absent-from-parent-subtree-exit-or-reparent",
          "before-quit",
          "clean-exit",
          "crashed",
          "external-os-adapter-windows-only",
          "integrity-failure",
          "killed",
          "launch-failed",
          "memory-eviction",
          "negative-cpu-delta",
          "normal",
          "oom",
          "os-query-failed",
          "os-response-invalid",
          "other",
          "parent-disconnect",
          "registration-disposed-not-os-exit",
          "render-process-gone:abnormal-exit",
          "render-process-gone:clean-exit",
          "render-process-gone:crashed",
          "render-process-gone:integrity-failure",
          "render-process-gone:killed",
          "render-process-gone:launch-failed",
          "render-process-gone:memory-eviction",
          "render-process-gone:oom",
          "signal:SIGBREAK",
          "signal:SIGHUP",
          "signal:SIGINT",
          "signal:SIGKILL",
          "signal:SIGQUIT",
          "signal:SIGTERM",
          "uncaughtException"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D02",
    "description": "Desktop main.shutdown.begin collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": true,
    "id": "desktop-main.shutdown.begin",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "desktop.lifecycle",
    "names": [
      "main.shutdown.begin"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/lifecycle.ts",
        "mode": "literal",
        "symbol": "observeCollection"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "available": {
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "enabled": {
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "hasNativeSample": {
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "helperRunning": {
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "physicalRepaint": {
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          false
        ]
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "supported": {
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D04",
    "description": "Read-only actual menubar capability receipt. Null setters states capability, not a zero/native setter sample.",
    "essential": false,
    "id": "desktop-menubar.capability",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "setters": {
        "missing": "platform-not-supported/os-version-not-supported/service-not-initialized/menubar-disabled/helper-not-ready/native-receipt-not-observed/use-native-setters-receipts",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "desktop.menubar",
    "names": [
      "menubar.capability"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/menubar/service.ts",
        "mode": "literal",
        "symbol": "observeMenubarCapability"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/menubar/__tests__/MacMenubarNativeHost.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "boundary": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "native-appkit-property-setters-not-repaint"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "helperGeneration": {
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "nativeMonotonicMs": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "physicalRepaint": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "pid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D04",
    "description": "Desktop menubar.native-setters collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-menubar.native-setters",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "setters": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "updates": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "desktop.menubar",
    "names": [
      "menubar.native-setters"
    ],
    "platforms": [
      "darwin"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/menubar/MacMenubarNativeHost.ts",
        "mode": "literal",
        "symbol": "observeCollection"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ready": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D04",
    "description": "Desktop menubar.publish collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-menubar.publish",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "publications": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "desktop.menubar",
    "names": [
      "menubar.publish"
    ],
    "platforms": [
      "darwin"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/menubar/MacMenubarNativeHost.ts",
        "mode": "literal",
        "symbol": "observeCollectionLazy"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "pid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "type": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "Browser",
          "GPU",
          "Network Service",
          "Utility",
          "Zygote",
          "Sandbox helper",
          "Pepper Plugin",
          "Pepper Plugin Broker",
          "other",
          "update",
          "open"
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D04",
    "description": "Desktop menubar.write collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-menubar.write",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "writes": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "desktop.menubar",
    "names": [
      "menubar.write"
    ],
    "platforms": [
      "darwin"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/menubar/MacMenubarNativeHost.ts",
        "mode": "literal",
        "symbol": "observeCollection"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "exitCode": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "pid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "reason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "abnormal-exit",
          "absent-from-app-metrics",
          "absent-from-parent-subtree-exit-or-reparent",
          "before-quit",
          "clean-exit",
          "crashed",
          "external-os-adapter-windows-only",
          "integrity-failure",
          "killed",
          "launch-failed",
          "memory-eviction",
          "negative-cpu-delta",
          "normal",
          "oom",
          "os-query-failed",
          "os-response-invalid",
          "other",
          "parent-disconnect",
          "registration-disposed-not-os-exit",
          "render-process-gone:abnormal-exit",
          "render-process-gone:clean-exit",
          "render-process-gone:crashed",
          "render-process-gone:integrity-failure",
          "render-process-gone:killed",
          "render-process-gone:launch-failed",
          "render-process-gone:memory-eviction",
          "render-process-gone:oom",
          "signal:SIGBREAK",
          "signal:SIGHUP",
          "signal:SIGINT",
          "signal:SIGKILL",
          "signal:SIGQUIT",
          "signal:SIGTERM",
          "uncaughtException"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D02",
    "description": "Desktop process.no-longer-observed collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": true,
    "id": "desktop-process.no-longer-observed",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "desktop.lifecycle",
    "names": [
      "process.no-longer-observed"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/process-monitor/continuous-collection.ts",
        "mode": "literal",
        "symbol": "observeCollection"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "identityStatus": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "collected",
          "unavailable"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "pid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "pidReused": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "startTimeUnixMs": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D02",
    "description": "Desktop process.observed collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": true,
    "id": "desktop-process.observed",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "desktop.lifecycle",
    "names": [
      "process.observed"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/process-monitor/continuous-collection.ts",
        "mode": "literal",
        "symbol": "observeCollection"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "exitCode": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "reason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "abnormal-exit",
          "absent-from-app-metrics",
          "absent-from-parent-subtree-exit-or-reparent",
          "before-quit",
          "clean-exit",
          "crashed",
          "external-os-adapter-windows-only",
          "integrity-failure",
          "killed",
          "launch-failed",
          "memory-eviction",
          "negative-cpu-delta",
          "normal",
          "oom",
          "os-query-failed",
          "os-response-invalid",
          "other",
          "parent-disconnect",
          "registration-disposed-not-os-exit",
          "render-process-gone:abnormal-exit",
          "render-process-gone:clean-exit",
          "render-process-gone:crashed",
          "render-process-gone:integrity-failure",
          "render-process-gone:killed",
          "render-process-gone:launch-failed",
          "render-process-gone:memory-eviction",
          "render-process-gone:oom",
          "signal:SIGBREAK",
          "signal:SIGHUP",
          "signal:SIGINT",
          "signal:SIGKILL",
          "signal:SIGQUIT",
          "signal:SIGTERM",
          "uncaughtException"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D02",
    "description": "Desktop process.os-no-longer-observed collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": true,
    "id": "desktop-process.os-no-longer-observed",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "desktop.lifecycle",
    "names": [
      "process.os-no-longer-observed"
    ],
    "platforms": [
      "win32"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/performance-trace/collection-recorder.ts",
        "mode": "native-boundary",
        "rationale": "Finite own calls inside exported RECORDER_SOURCE script; executed in isolated UtilityProcess.",
        "symbol": "own"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "pid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ppid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "startTimeTicks": {
        "maxLength": 256,
        "missing": "OS numeric process creation ticks; no executable path; absent when unavailable",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D02",
    "description": "Desktop process.os-observed collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": true,
    "id": "desktop-process.os-observed",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "desktop.lifecycle",
    "names": [
      "process.os-observed"
    ],
    "platforms": [
      "win32"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/performance-trace/collection-recorder.ts",
        "mode": "native-boundary",
        "rationale": "Finite own calls inside exported RECORDER_SOURCE script; executed in isolated UtilityProcess.",
        "symbol": "own"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "outcome": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "completed",
          "end",
          "error",
          "failed"
        ]
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sessionFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "threadFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "turnIdentity": {
        "maxLength": 256,
        "missing": "host-owned operation ID, no request body; absent when unavailable",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "turnIdentityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-unambiguous-host-turn-owner"
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D11",
    "description": "Desktop proxy.stream.end collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-proxy.stream.end",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "bodyBytes": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "elapsed": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "desktop.stream",
    "names": [
      "proxy.stream.end"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/performance-trace/proxy-attempt.ts",
        "mode": "literal",
        "symbol": "emit"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sessionFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "threadFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "turnIdentity": {
        "maxLength": 256,
        "missing": "host-owned operation ID, no request body; absent when unavailable",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "turnIdentityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-unambiguous-host-turn-owner"
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D11",
    "description": "Desktop proxy.stream.first-body collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-proxy.stream.first-body",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "elapsed": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "desktop.stream",
    "names": [
      "proxy.stream.first-body"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/performance-trace/proxy-attempt.ts",
        "mode": "literal",
        "symbol": "emit"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sessionFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sse": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "threadFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "turnIdentity": {
        "maxLength": 256,
        "missing": "host-owned operation ID, no request body; absent when unavailable",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "turnIdentityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-unambiguous-host-turn-owner"
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D11",
    "description": "Desktop proxy.stream.headers collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-proxy.stream.headers",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "status": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "desktop.stream",
    "names": [
      "proxy.stream.headers"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/performance-trace/proxy-attempt.ts",
        "mode": "literal",
        "symbol": "emit"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "declaredStream": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sessionFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "threadFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "turnIdentity": {
        "maxLength": 256,
        "missing": "host-owned operation ID, no request body; absent when unavailable",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "turnIdentityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-unambiguous-host-turn-owner"
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D11",
    "description": "Desktop proxy.stream.start collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-proxy.stream.start",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "requestBytes": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      }
    },
    "module": "desktop.stream",
    "names": [
      "proxy.stream.start"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/performance-trace/proxy-attempt.ts",
        "mode": "literal",
        "symbol": "emit"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "actualNetworkRequests": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "interactive": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "stale": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D04",
    "description": "Desktop quota.publish collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-quota.publish",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "listeners": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "version": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "desktop.menubar",
    "names": [
      "quota.publish"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/quota-overview/service.ts",
        "mode": "literal",
        "symbol": "observeCollection"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "force": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "interactive": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "started": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D04",
    "description": "Desktop quota.refresh-request collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-quota.refresh-request",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "requests": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "desktop.menubar",
    "names": [
      "quota.refresh-request"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/quota-overview/service.ts",
        "mode": "literal",
        "symbol": "observeCollectionLazy"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "exitCode": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "reason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "abnormal-exit",
          "absent-from-app-metrics",
          "absent-from-parent-subtree-exit-or-reparent",
          "before-quit",
          "clean-exit",
          "crashed",
          "external-os-adapter-windows-only",
          "integrity-failure",
          "killed",
          "launch-failed",
          "memory-eviction",
          "negative-cpu-delta",
          "normal",
          "oom",
          "os-query-failed",
          "os-response-invalid",
          "other",
          "parent-disconnect",
          "registration-disposed-not-os-exit",
          "render-process-gone:abnormal-exit",
          "render-process-gone:clean-exit",
          "render-process-gone:crashed",
          "render-process-gone:integrity-failure",
          "render-process-gone:killed",
          "render-process-gone:launch-failed",
          "render-process-gone:memory-eviction",
          "render-process-gone:oom",
          "signal:SIGBREAK",
          "signal:SIGHUP",
          "signal:SIGINT",
          "signal:SIGKILL",
          "signal:SIGQUIT",
          "signal:SIGTERM",
          "uncaughtException"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "webContentsId": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D02",
    "description": "Desktop renderer.exit collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": true,
    "id": "desktop-renderer.exit",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "exitCode": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "desktop.lifecycle",
    "names": [
      "renderer.exit"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/performance-trace/collection-desktop.ts",
        "mode": "literal",
        "symbol": "observeCollection"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "boundary": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cdp-isolate-cppgc-brief-not-all-blink-memory"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateCompletion": {
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "pid": {
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "probeEndedAt": {
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "probeId": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "probeStartedAt": {
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "processCreatedAt": {
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "status": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "collected",
          "zero-ambiguous",
          "unsupported-field",
          "invalid-value",
          "debugger-busy",
          "attach-failed",
          "command-failed",
          "deadline",
          "target-changed",
          "closed",
          "late-completion",
          "process-identity-unavailable"
        ]
      },
      "targetGeneration": {
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "webContentsId": {
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D01",
    "description": "Opt-in target isolate JS used/allocated heap, backing storage and CppHeap via Runtime.getHeapUsage. Categories overlap and are not total process memory. CppHeap zero stays ambiguous; other counters independently preserve zero. No object graph, text or paths.",
    "essential": false,
    "id": "desktop-renderer.heap-probe",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "backingStorageSize": {
        "missing": "explicit-measurement-reason-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "deadline": {
        "missing": "explicit-measurement-reason-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "embedderHeapUsedSize": {
        "missing": "explicit-measurement-reason-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "probeWall": {
        "missing": "explicit-measurement-reason-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "totalSize": {
        "missing": "explicit-measurement-reason-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "usedSize": {
        "missing": "explicit-measurement-reason-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      }
    },
    "module": "desktop.renderer",
    "names": [
      "renderer.heap-probe"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/performance-trace/collection-renderer-heap.ts",
        "mode": "literal",
        "symbol": "startRendererHeapProbe"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collectionSdk.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "animation": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "boundary": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "accepted-exact-query-result-not-dom-commit",
          "exact-result-row-visible-layout-not-physical-display",
          "ipc-invoke-roundtrip-not-one-way-delivery",
          "postMessage-sync-serialization-and-enqueue-not-pure-encode",
          "whole-worker-operation-not-sql-only"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "composing": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "hidden": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "identityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-correlated-identity"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "messageFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "physicalDisplay": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "pid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "rangeUnit": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "utf16-code-units"
        ]
      },
      "sequenceReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "renderer-did-not-supply-sequence"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sessionFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "streamIdentityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-validated-ingress-identity"
        ]
      },
      "terminal": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "wholeDocument": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowScopeReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "legacy-producer-no-window",
          "unknown-or-unregistered-window"
        ]
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D03",
    "description": "Renderer transport heartbeat and bounded drop counter; integrity-only timer remains when globally on even if input/resource/business modules are disabled. Global off installs nothing.",
    "essential": true,
    "id": "desktop-renderer.heartbeat",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "batchCount": {
        "aliases": [
          "batchCount"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "count": {
        "aliases": [
          "count"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "durationMs": {
        "aliases": [
          "durationMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "latestAgeMs": {
        "aliases": [
          "latestAgeMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "limit": {
        "aliases": [
          "limit"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "rangeEnd": {
        "aliases": [
          "rangeEnd"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "rangeStart": {
        "aliases": [
          "rangeStart"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "size": {
        "aliases": [
          "size"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "version": {
        "aliases": [
          "version"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "desktop.renderer",
    "names": [
      "renderer.heartbeat"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/renderer/lib/continuousCollection.ts",
        "mode": "literal",
        "symbol": "record"
      },
      {
        "file": "apps/desktop/src/main/performance-trace/collection-renderer.ts",
        "mode": "adapter",
        "rationale": "Nested emit closure in recordRendererCollection; event name must be a key of generated rendererPerformanceCatalog before this SDK emission. The renderer projection is the finite name authority.",
        "symbol": "emit"
      }
    ],
    "renderer": true,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/renderer/lib/__tests__/continuousCollection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "animation": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "boundary": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "accepted-exact-query-result-not-dom-commit",
          "exact-result-row-visible-layout-not-physical-display",
          "ipc-invoke-roundtrip-not-one-way-delivery",
          "postMessage-sync-serialization-and-enqueue-not-pure-encode",
          "whole-worker-operation-not-sql-only"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "composing": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "hidden": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "identityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-correlated-identity"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "messageFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "physicalDisplay": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "pid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "rangeUnit": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "utf16-code-units"
        ]
      },
      "sequenceReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "renderer-did-not-supply-sequence"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sessionFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "streamIdentityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-validated-ingress-identity"
        ]
      },
      "terminal": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "wholeDocument": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowScopeReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "legacy-producer-no-window",
          "unknown-or-unregistered-window"
        ]
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D01",
    "description": "Message store reference inventory after periodic maintenance. Characters are UTF-16 code units counted by the existing eviction estimator, not allocated bytes. Evictable means eligible under current soft eviction rules; protected includes active, busy or otherwise ineligible sessions. Retention budgets are policy, not health thresholds.",
    "essential": false,
    "id": "desktop-renderer.message-cache",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "activeViewSessions": {
        "aliases": [
          "activeViewSessions"
        ],
        "missing": "not-observed-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "cachedCharacters": {
        "aliases": [
          "cachedCharacters"
        ],
        "missing": "not-observed-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "cachedMessages": {
        "aliases": [
          "cachedMessages"
        ],
        "missing": "not-observed-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "cachedSessions": {
        "aliases": [
          "cachedSessions"
        ],
        "missing": "not-observed-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "characterBudget": {
        "aliases": [
          "characterBudget"
        ],
        "missing": "not-observed-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "evictableCharacters": {
        "aliases": [
          "evictableCharacters"
        ],
        "missing": "not-observed-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "evictableSessions": {
        "aliases": [
          "evictableSessions"
        ],
        "missing": "not-observed-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "messageBudget": {
        "aliases": [
          "messageBudget"
        ],
        "missing": "not-observed-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "protectedSessions": {
        "aliases": [
          "protectedSessions"
        ],
        "missing": "not-observed-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "desktop.renderer",
    "names": [
      "renderer.message-cache"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/renderer/lib/makerChatStore.ts",
        "mode": "literal",
        "symbol": "recordMessageCacheOwnership"
      }
    ],
    "renderer": true,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collectionSdk.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "animation": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "boundary": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "accepted-exact-query-result-not-dom-commit",
          "exact-result-row-visible-layout-not-physical-display",
          "ipc-invoke-roundtrip-not-one-way-delivery",
          "postMessage-sync-serialization-and-enqueue-not-pure-encode",
          "whole-worker-operation-not-sql-only"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "composing": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "hidden": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "identityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-correlated-identity"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "messageFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "physicalDisplay": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "pid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "rangeUnit": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "utf16-code-units"
        ]
      },
      "sequenceReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "renderer-did-not-supply-sequence"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sessionFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "streamIdentityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-validated-ingress-identity"
        ]
      },
      "terminal": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "wholeDocument": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowScopeReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "legacy-producer-no-window",
          "unknown-or-unregistered-window"
        ]
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D01",
    "description": "Observed message-store reference removal after purge or soft eviction. Characters are UTF-16 estimator units, not freed bytes; other owners may still hold objects. Zero is an actual unchanged store result, not missing collection.",
    "essential": false,
    "id": "desktop-renderer.message-cache-release",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "remainingCharacters": {
        "aliases": [
          "remainingCharacters"
        ],
        "missing": "not-observed-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "remainingRows": {
        "aliases": [
          "remainingRows"
        ],
        "missing": "not-observed-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "removedCharacters": {
        "aliases": [
          "removedCharacters"
        ],
        "missing": "not-observed-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "removedRows": {
        "aliases": [
          "removedRows"
        ],
        "missing": "not-observed-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "desktop.renderer",
    "names": [
      "renderer.message-cache-release"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/renderer/lib/makerChatStore.ts",
        "mode": "literal",
        "symbol": "recordMessageCacheRelease"
      }
    ],
    "renderer": true,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collectionSdk.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "animation": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "boundary": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "accepted-exact-query-result-not-dom-commit",
          "exact-result-row-visible-layout-not-physical-display",
          "ipc-invoke-roundtrip-not-one-way-delivery",
          "postMessage-sync-serialization-and-enqueue-not-pure-encode",
          "whole-worker-operation-not-sql-only"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "composing": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "hidden": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "identityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-correlated-identity"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "messageFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "physicalDisplay": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "pid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "rangeUnit": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "utf16-code-units"
        ]
      },
      "sequenceReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "renderer-did-not-supply-sequence"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sessionFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "streamIdentityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-validated-ingress-identity"
        ]
      },
      "terminal": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "wholeDocument": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowScopeReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "legacy-producer-no-window",
          "unknown-or-unregistered-window"
        ]
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D01",
    "description": "Desktop renderer.resource collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-renderer.resource",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "batchCount": {
        "aliases": [
          "batchCount"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "count": {
        "aliases": [
          "count"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "durationMs": {
        "aliases": [
          "durationMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "jsUsed": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "latestAgeMs": {
        "aliases": [
          "latestAgeMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "limit": {
        "aliases": [
          "limit"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "oilpan": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "rangeEnd": {
        "aliases": [
          "rangeEnd"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "rangeStart": {
        "aliases": [
          "rangeStart"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "rendererGcPause": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "size": {
        "aliases": [
          "size"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "version": {
        "aliases": [
          "version"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "desktop.renderer",
    "names": [
      "renderer.resource"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/renderer/lib/continuousCollection.ts",
        "mode": "literal",
        "symbol": "record"
      },
      {
        "file": "apps/desktop/src/main/performance-trace/collection-renderer.ts",
        "mode": "adapter",
        "rationale": "Nested emit closure in recordRendererCollection; event name must be a key of generated rendererPerformanceCatalog before this SDK emission. The renderer projection is the finite name authority.",
        "symbol": "emit"
      }
    ],
    "renderer": true,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/renderer/lib/__tests__/continuousCollection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "pid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "reason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "abnormal-exit",
          "absent-from-app-metrics",
          "absent-from-parent-subtree-exit-or-reparent",
          "before-quit",
          "clean-exit",
          "crashed",
          "external-os-adapter-windows-only",
          "integrity-failure",
          "killed",
          "launch-failed",
          "memory-eviction",
          "negative-cpu-delta",
          "normal",
          "oom",
          "os-query-failed",
          "os-response-invalid",
          "other",
          "parent-disconnect",
          "registration-disposed-not-os-exit",
          "render-process-gone:abnormal-exit",
          "render-process-gone:clean-exit",
          "render-process-gone:crashed",
          "render-process-gone:integrity-failure",
          "render-process-gone:killed",
          "render-process-gone:launch-failed",
          "render-process-gone:memory-eviction",
          "render-process-gone:oom",
          "signal:SIGBREAK",
          "signal:SIGHUP",
          "signal:SIGINT",
          "signal:SIGKILL",
          "signal:SIGQUIT",
          "signal:SIGTERM",
          "uncaughtException"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D01",
    "description": "Desktop resource.cpu-invalid collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-resource.cpu-invalid",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "desktop.resources",
    "names": [
      "resource.cpu-invalid"
    ],
    "platforms": [
      "win32"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/performance-trace/collection-recorder.ts",
        "mode": "native-boundary",
        "rationale": "Finite own calls inside exported RECORDER_SOURCE script; executed in isolated UtilityProcess.",
        "symbol": "own"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "cpuBasis": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cumulative-single-process"
        ]
      },
      "firstSample": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "pid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ppid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "startTimeTicks": {
        "maxLength": 256,
        "missing": "OS numeric process creation ticks; no executable path; absent when unavailable",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D01",
    "description": "Desktop resource.external-process collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-resource.external-process",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "cpuCumulativeMs": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "cpuDeltaMs": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "privateCommitBytes": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "sampleCostMs": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "wallIntervalMs": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "workingSetBytes": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      }
    },
    "module": "desktop.resources",
    "names": [
      "resource.external-process"
    ],
    "platforms": [
      "win32"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/performance-trace/collection-recorder.ts",
        "mode": "native-boundary",
        "rationale": "Finite own calls inside exported RECORDER_SOURCE script; executed in isolated UtilityProcess.",
        "symbol": "own"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "pid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D01",
    "description": "Main isolate JS used/allocated/available heap, external and ArrayBuffer bytes, V8 malloc and context counts; process RSS includes workers. Overlapping counters must not be summed. No object contents.",
    "essential": false,
    "id": "desktop-resource.main-js",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "actualInterval": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "arrayBuffer": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "collectorSampleCost": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "detachedContexts": {
        "missing": "explicit-measurement-reason-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "external": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "jsAvailable": {
        "missing": "explicit-measurement-reason-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "jsLimit": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "jsTotal": {
        "missing": "explicit-measurement-reason-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "jsUsed": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "nativeContexts": {
        "missing": "explicit-measurement-reason-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "nativeMalloc": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "rss": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "systemCommit": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      }
    },
    "module": "desktop.resources",
    "names": [
      "resource.main-js"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/process-monitor/continuous-collection.ts",
        "mode": "literal",
        "symbol": "observeCollection"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "pid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "startTimeUnixMs": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D01",
    "description": "Desktop resource.sample collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-resource.sample",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "cpuCumulative": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "cpuDelta": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "cpuPercentOneCore": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "percent-one-core"
      },
      "cpuWallInterval": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "oilpan": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "privateCommit": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "workingSet": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      }
    },
    "module": "desktop.resources",
    "names": [
      "resource.sample"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/process-monitor/continuous-collection.ts",
        "mode": "literal",
        "symbol": "observeCollection"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D01",
    "description": "Desktop resource.sample-failed collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-resource.sample-failed",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "sample": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "desktop.resources",
    "names": [
      "resource.sample-failed"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/process-monitor/continuous-collection.ts",
        "mode": "literal",
        "symbol": "observeCollection"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "scope": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "system-not-process"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D01",
    "description": "Desktop resource.system collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-resource.system",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "systemCommitBytes": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "systemCommitLimitBytes": {
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      }
    },
    "module": "desktop.resources",
    "names": [
      "resource.system"
    ],
    "platforms": [
      "win32"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/performance-trace/collection-recorder.ts",
        "mode": "native-boundary",
        "rationale": "Finite own calls inside exported RECORDER_SOURCE script; executed in isolated UtilityProcess.",
        "symbol": "own"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "animation": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "boundary": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "accepted-exact-query-result-not-dom-commit",
          "exact-result-row-visible-layout-not-physical-display",
          "ipc-invoke-roundtrip-not-one-way-delivery",
          "postMessage-sync-serialization-and-enqueue-not-pure-encode",
          "whole-worker-operation-not-sql-only"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "composing": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "hidden": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "identityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-correlated-identity"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "messageFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "physicalDisplay": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "pid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "rangeUnit": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "utf16-code-units"
        ]
      },
      "sequenceReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "renderer-did-not-supply-sequence"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sessionFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "streamIdentityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-validated-ingress-identity"
        ]
      },
      "terminal": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "wholeDocument": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowScopeReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "legacy-producer-no-window",
          "unknown-or-unregistered-window"
        ]
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D11",
    "description": "Desktop stream.commit collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-stream.commit",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "batchCount": {
        "aliases": [
          "batchCount"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "commitCount": {
        "missing": "not-emitted-by-older-producer",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "count": {
        "aliases": [
          "count"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "durationMs": {
        "aliases": [
          "durationMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "latestAgeMs": {
        "aliases": [
          "latestAgeMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "limit": {
        "aliases": [
          "limit"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "rangeEnd": {
        "aliases": [
          "rangeEnd"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "rangeStart": {
        "aliases": [
          "rangeStart"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "size": {
        "aliases": [
          "size"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "version": {
        "aliases": [
          "version"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "desktop.stream",
    "names": [
      "stream.commit"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/renderer/lib/markdownCollection.ts",
        "mode": "literal",
        "symbol": "recordContinuousCollection"
      },
      {
        "file": "apps/desktop/src/main/performance-trace/collection-renderer.ts",
        "mode": "adapter",
        "rationale": "Nested emit closure in recordRendererCollection; event name must be a key of generated rendererPerformanceCatalog before this SDK emission. The renderer projection is the finite name authority.",
        "symbol": "emit"
      }
    ],
    "renderer": true,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/renderer/lib/__tests__/continuousCollection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "animation": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "boundary": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "accepted-exact-query-result-not-dom-commit",
          "exact-result-row-visible-layout-not-physical-display",
          "ipc-invoke-roundtrip-not-one-way-delivery",
          "postMessage-sync-serialization-and-enqueue-not-pure-encode",
          "whole-worker-operation-not-sql-only"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "composing": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "hidden": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "identityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-correlated-identity"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "messageFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "physicalDisplay": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "pid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "rangeUnit": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "utf16-code-units"
        ]
      },
      "sequenceReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "renderer-did-not-supply-sequence"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sessionFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "streamIdentityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-validated-ingress-identity"
        ]
      },
      "terminal": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "wholeDocument": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowScopeReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "legacy-producer-no-window",
          "unknown-or-unregistered-window"
        ]
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D11",
    "description": "Desktop stream.dom-proxy collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-stream.dom-proxy",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "batchCount": {
        "aliases": [
          "batchCount"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "count": {
        "aliases": [
          "count"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "durationMs": {
        "aliases": [
          "durationMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "latestAgeMs": {
        "aliases": [
          "latestAgeMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "limit": {
        "aliases": [
          "limit"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "rangeEnd": {
        "aliases": [
          "rangeEnd"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "rangeStart": {
        "aliases": [
          "rangeStart"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "size": {
        "aliases": [
          "size"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "version": {
        "aliases": [
          "version"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "visibilityDelay": {
        "missing": "no-public-physical-presentation-feedback",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "desktop.stream",
    "names": [
      "stream.dom-proxy"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/renderer/lib/replyReceiptProbe.ts",
        "mode": "literal",
        "symbol": "recordContinuousCollection"
      },
      {
        "file": "apps/desktop/src/main/performance-trace/collection-renderer.ts",
        "mode": "adapter",
        "rationale": "Nested emit closure in recordRendererCollection; event name must be a key of generated rendererPerformanceCatalog before this SDK emission. The renderer projection is the finite name authority.",
        "symbol": "emit"
      }
    ],
    "renderer": true,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/renderer/lib/__tests__/continuousCollection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "animation": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "boundary": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "accepted-exact-query-result-not-dom-commit",
          "exact-result-row-visible-layout-not-physical-display",
          "ipc-invoke-roundtrip-not-one-way-delivery",
          "postMessage-sync-serialization-and-enqueue-not-pure-encode",
          "whole-worker-operation-not-sql-only"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "composing": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "hidden": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "identityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-correlated-identity"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "messageFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "physicalDisplay": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "pid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "rangeUnit": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "utf16-code-units"
        ]
      },
      "sequenceReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "renderer-did-not-supply-sequence"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sessionFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "streamIdentityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-validated-ingress-identity"
        ]
      },
      "terminal": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "wholeDocument": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowScopeReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "legacy-producer-no-window",
          "unknown-or-unregistered-window"
        ]
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D11",
    "description": "Desktop stream.enqueue collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-stream.enqueue",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "batchCount": {
        "aliases": [
          "batchCount"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "count": {
        "aliases": [
          "count"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "durationMs": {
        "aliases": [
          "durationMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "latestAgeMs": {
        "aliases": [
          "latestAgeMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "limit": {
        "aliases": [
          "limit"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "rangeEnd": {
        "aliases": [
          "rangeEnd"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "rangeStart": {
        "aliases": [
          "rangeStart"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "size": {
        "aliases": [
          "size"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "version": {
        "aliases": [
          "version"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "desktop.stream",
    "names": [
      "stream.enqueue"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/performance-trace/collection-renderer.ts",
        "mode": "adapter",
        "rationale": "Nested emit closure in recordRendererCollection; event name must be a key of generated rendererPerformanceCatalog before this SDK emission. The renderer projection is the finite name authority.",
        "symbol": "emit"
      },
      {
        "file": "apps/desktop/src/renderer/lib/replyReceiptProbe.ts",
        "mode": "bounded-family",
        "rationale": "Parameter is limited to stream.enqueue and stream.terminal at production calls.",
        "symbol": "noteReplyStreamStage"
      }
    ],
    "renderer": true,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/renderer/lib/__tests__/continuousCollection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "animation": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "boundary": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "accepted-exact-query-result-not-dom-commit",
          "exact-result-row-visible-layout-not-physical-display",
          "ipc-invoke-roundtrip-not-one-way-delivery",
          "postMessage-sync-serialization-and-enqueue-not-pure-encode",
          "whole-worker-operation-not-sql-only"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "composing": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "hidden": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "identityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-correlated-identity"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "messageFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "physicalDisplay": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "pid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "rangeUnit": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "utf16-code-units"
        ]
      },
      "sequenceReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "renderer-did-not-supply-sequence"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sessionFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "streamIdentityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-validated-ingress-identity"
        ]
      },
      "terminal": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "wholeDocument": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowScopeReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "legacy-producer-no-window",
          "unknown-or-unregistered-window"
        ]
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D11",
    "description": "Desktop stream.flush collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-stream.flush",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "batchCount": {
        "aliases": [
          "batchCount"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "count": {
        "aliases": [
          "count"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "durationMs": {
        "aliases": [
          "durationMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "latestAgeMs": {
        "aliases": [
          "latestAgeMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "limit": {
        "aliases": [
          "limit"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "rangeEnd": {
        "aliases": [
          "rangeEnd"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "rangeStart": {
        "aliases": [
          "rangeStart"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "size": {
        "aliases": [
          "size"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "version": {
        "aliases": [
          "version"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "desktop.stream",
    "names": [
      "stream.flush"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/renderer/lib/replyReceiptProbe.ts",
        "mode": "literal",
        "symbol": "recordContinuousCollection"
      },
      {
        "file": "apps/desktop/src/main/performance-trace/collection-renderer.ts",
        "mode": "adapter",
        "rationale": "Nested emit closure in recordRendererCollection; event name must be a key of generated rendererPerformanceCatalog before this SDK emission. The renderer projection is the finite name authority.",
        "symbol": "emit"
      }
    ],
    "renderer": true,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/renderer/lib/__tests__/continuousCollection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "bindingStatus": {
        "maxLength": 256,
        "missing": "Exact persisted-message owner unavailable; see bindingStatus/missingReason. No inferred identity.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "bound",
          "unknown"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "messageFingerprint": {
        "maxLength": 64,
        "missing": "Exact persisted-message owner unavailable; see bindingStatus/missingReason. No inferred identity.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "missingReason": {
        "maxLength": 256,
        "missing": "Exact persisted-message owner unavailable; see bindingStatus/missingReason. No inferred identity.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "missing-event-owner",
          "no-exact-turn-owner",
          "attempt-mismatch",
          "unknown-owner-scope"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sessionFingerprint": {
        "maxLength": 64,
        "missing": "Exact persisted-message owner unavailable; see bindingStatus/missingReason. No inferred identity.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "sessionInstanceId": {
        "maxLength": 256,
        "missing": "Exact persisted-message owner unavailable; see bindingStatus/missingReason. No inferred identity.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "turnAttemptToken": {
        "missing": "Actual event turn attempt token unavailable; null is not inferred from the send attempt.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "turnGeneration": {
        "missing": "Exact persisted-message owner unavailable; see bindingStatus/missingReason. No inferred identity.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D11",
    "description": "Main broadcast binds an actual persistence-assigned message ID and exact engine turn ownership to same-domain session/message HMACs. This is not a durable-write receipt. No content or raw business session/message IDs; no cross-clock duration claim.",
    "essential": false,
    "id": "desktop-stream.owner-binding",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "desktop.stream",
    "names": [
      "stream.owner-binding"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/performance-trace/stream-owner-binding.ts",
        "mode": "literal",
        "symbol": "observeStreamOwnerBinding"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/maker-ipc/__tests__/sessionEventPipeline.test.ts",
      "packages/maker-shared/src/__tests__/performanceSdk.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "animation": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "boundary": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "accepted-exact-query-result-not-dom-commit",
          "exact-result-row-visible-layout-not-physical-display",
          "ipc-invoke-roundtrip-not-one-way-delivery",
          "postMessage-sync-serialization-and-enqueue-not-pure-encode",
          "whole-worker-operation-not-sql-only"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "composing": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "hidden": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "identityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-correlated-identity"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "messageFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "physicalDisplay": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "pid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "rangeUnit": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "utf16-code-units"
        ]
      },
      "sequenceReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "renderer-did-not-supply-sequence"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sessionFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "streamIdentityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-validated-ingress-identity"
        ]
      },
      "terminal": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "wholeDocument": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowScopeReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "legacy-producer-no-window",
          "unknown-or-unregistered-window"
        ]
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D11",
    "description": "Desktop stream.parse collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-stream.parse",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "batchCount": {
        "aliases": [
          "batchCount"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "count": {
        "aliases": [
          "count"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "durationMs": {
        "aliases": [
          "durationMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "latestAgeMs": {
        "aliases": [
          "latestAgeMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "limit": {
        "aliases": [
          "limit"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "rangeEnd": {
        "aliases": [
          "rangeEnd"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "rangeStart": {
        "aliases": [
          "rangeStart"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "size": {
        "aliases": [
          "size"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "version": {
        "aliases": [
          "version"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "desktop.stream",
    "names": [
      "stream.parse"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/renderer/lib/markdownCollection.ts",
        "mode": "literal",
        "symbol": "recordContinuousCollection"
      },
      {
        "file": "apps/desktop/src/main/performance-trace/collection-renderer.ts",
        "mode": "adapter",
        "rationale": "Nested emit closure in recordRendererCollection; event name must be a key of generated rendererPerformanceCatalog before this SDK emission. The renderer projection is the finite name authority.",
        "symbol": "emit"
      }
    ],
    "renderer": true,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/renderer/lib/__tests__/continuousCollection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "animation": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "boundary": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "accepted-exact-query-result-not-dom-commit",
          "exact-result-row-visible-layout-not-physical-display",
          "ipc-invoke-roundtrip-not-one-way-delivery",
          "postMessage-sync-serialization-and-enqueue-not-pure-encode",
          "whole-worker-operation-not-sql-only"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "composing": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "hidden": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "identityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-correlated-identity"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "messageFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "physicalDisplay": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "pid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "rangeUnit": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "utf16-code-units"
        ]
      },
      "sequenceReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "renderer-did-not-supply-sequence"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sessionFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "streamIdentityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-validated-ingress-identity"
        ]
      },
      "terminal": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "wholeDocument": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowScopeReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "legacy-producer-no-window",
          "unknown-or-unregistered-window"
        ]
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D11",
    "description": "Desktop stream.recv collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-stream.recv",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "batchCount": {
        "aliases": [
          "batchCount"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "count": {
        "aliases": [
          "count"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "durationMs": {
        "aliases": [
          "durationMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "latestAgeMs": {
        "aliases": [
          "latestAgeMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "limit": {
        "aliases": [
          "limit"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "rangeEnd": {
        "aliases": [
          "rangeEnd"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "rangeStart": {
        "aliases": [
          "rangeStart"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "size": {
        "aliases": [
          "size"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "textDeltaCount": {
        "missing": "not-emitted-by-older-producer",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "version": {
        "aliases": [
          "version"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "desktop.stream",
    "names": [
      "stream.recv"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/renderer/lib/replyReceiptProbe.ts",
        "mode": "literal",
        "symbol": "recordContinuousCollection"
      },
      {
        "file": "apps/desktop/src/main/performance-trace/collection-renderer.ts",
        "mode": "adapter",
        "rationale": "Nested emit closure in recordRendererCollection; event name must be a key of generated rendererPerformanceCatalog before this SDK emission. The renderer projection is the finite name authority.",
        "symbol": "emit"
      }
    ],
    "renderer": true,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/renderer/lib/__tests__/continuousCollection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "animation": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "boundary": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "accepted-exact-query-result-not-dom-commit",
          "exact-result-row-visible-layout-not-physical-display",
          "ipc-invoke-roundtrip-not-one-way-delivery",
          "postMessage-sync-serialization-and-enqueue-not-pure-encode",
          "whole-worker-operation-not-sql-only"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "composing": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "hidden": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "identityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-correlated-identity"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "messageFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "physicalDisplay": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "pid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "rangeUnit": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "utf16-code-units"
        ]
      },
      "sequenceReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "renderer-did-not-supply-sequence"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sessionFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "streamIdentityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-validated-ingress-identity"
        ]
      },
      "terminal": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "wholeDocument": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowScopeReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "legacy-producer-no-window",
          "unknown-or-unregistered-window"
        ]
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D11",
    "description": "Desktop stream.skipped collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-stream.skipped",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "batchCount": {
        "aliases": [
          "batchCount"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "count": {
        "aliases": [
          "count"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "durationMs": {
        "aliases": [
          "durationMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "latestAgeMs": {
        "aliases": [
          "latestAgeMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "limit": {
        "aliases": [
          "limit"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "rangeEnd": {
        "aliases": [
          "rangeEnd"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "rangeStart": {
        "aliases": [
          "rangeStart"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "size": {
        "aliases": [
          "size"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "version": {
        "aliases": [
          "version"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "desktop.stream",
    "names": [
      "stream.skipped"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/renderer/lib/replyReceiptProbe.ts",
        "mode": "literal",
        "symbol": "recordContinuousCollection"
      },
      {
        "file": "apps/desktop/src/main/performance-trace/collection-renderer.ts",
        "mode": "adapter",
        "rationale": "Nested emit closure in recordRendererCollection; event name must be a key of generated rendererPerformanceCatalog before this SDK emission. The renderer projection is the finite name authority.",
        "symbol": "emit"
      }
    ],
    "renderer": true,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/renderer/lib/__tests__/continuousCollection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "animation": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "boundary": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "accepted-exact-query-result-not-dom-commit",
          "exact-result-row-visible-layout-not-physical-display",
          "ipc-invoke-roundtrip-not-one-way-delivery",
          "postMessage-sync-serialization-and-enqueue-not-pure-encode",
          "whole-worker-operation-not-sql-only"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "composing": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "hidden": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "identityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-correlated-identity"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "messageFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "physicalDisplay": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "pid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "rangeUnit": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "utf16-code-units"
        ]
      },
      "sequenceReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "renderer-did-not-supply-sequence"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sessionFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "streamIdentityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-validated-ingress-identity"
        ]
      },
      "terminal": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "wholeDocument": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowScopeReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "legacy-producer-no-window",
          "unknown-or-unregistered-window"
        ]
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D11",
    "description": "Desktop stream.store collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-stream.store",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "batchCount": {
        "aliases": [
          "batchCount"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "count": {
        "aliases": [
          "count"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "durationMs": {
        "aliases": [
          "durationMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "flushCount": {
        "missing": "not-emitted-by-older-producer",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "latestAgeMs": {
        "aliases": [
          "latestAgeMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "limit": {
        "aliases": [
          "limit"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "rangeEnd": {
        "aliases": [
          "rangeEnd"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "rangeStart": {
        "aliases": [
          "rangeStart"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "size": {
        "aliases": [
          "size"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "version": {
        "aliases": [
          "version"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "desktop.stream",
    "names": [
      "stream.store"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/renderer/lib/makerChatStore.ts",
        "mode": "literal",
        "symbol": "recordContinuousCollection"
      },
      {
        "file": "apps/desktop/src/main/performance-trace/collection-renderer.ts",
        "mode": "adapter",
        "rationale": "Nested emit closure in recordRendererCollection; event name must be a key of generated rendererPerformanceCatalog before this SDK emission. The renderer projection is the finite name authority.",
        "symbol": "emit"
      }
    ],
    "renderer": true,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/renderer/lib/__tests__/continuousCollection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "animation": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "boundary": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "accepted-exact-query-result-not-dom-commit",
          "exact-result-row-visible-layout-not-physical-display",
          "ipc-invoke-roundtrip-not-one-way-delivery",
          "postMessage-sync-serialization-and-enqueue-not-pure-encode",
          "whole-worker-operation-not-sql-only"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "composing": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "hidden": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "identityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-correlated-identity"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "messageFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "physicalDisplay": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "pid": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "rangeUnit": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "utf16-code-units"
        ]
      },
      "sequenceReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "renderer-did-not-supply-sequence"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sessionFingerprint": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "streamIdentityReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "no-validated-ingress-identity"
        ]
      },
      "terminal": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "wholeDocument": {
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowScopeReason": {
        "maxLength": 256,
        "missing": "optional-at-this-boundary; absent does not imply zero",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "legacy-producer-no-window",
          "unknown-or-unregistered-window"
        ]
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D11",
    "description": "Desktop stream.terminal collection boundary; scalar metadata only, not a diagnosis or physical-display claim.",
    "essential": false,
    "id": "desktop-stream.terminal",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "batchCount": {
        "aliases": [
          "batchCount"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "count": {
        "aliases": [
          "count"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "durationMs": {
        "aliases": [
          "durationMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "latestAgeMs": {
        "aliases": [
          "latestAgeMs"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "limit": {
        "aliases": [
          "limit"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "rangeEnd": {
        "aliases": [
          "rangeEnd"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "rangeStart": {
        "aliases": [
          "rangeStart"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "size": {
        "aliases": [
          "size"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "version": {
        "aliases": [
          "version"
        ],
        "missing": "unavailable-with-explicit-measurement-reason-or-not-applicable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "desktop.stream",
    "names": [
      "stream.terminal"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/performance-trace/collection-renderer.ts",
        "mode": "adapter",
        "rationale": "Nested emit closure in recordRendererCollection; event name must be a key of generated rendererPerformanceCatalog before this SDK emission. The renderer projection is the finite name authority.",
        "symbol": "emit"
      },
      {
        "file": "apps/desktop/src/renderer/lib/replyReceiptProbe.ts",
        "mode": "bounded-family",
        "rationale": "Parameter is limited to stream.enqueue and stream.terminal at production calls.",
        "symbol": "noteReplyStreamStage"
      }
    ],
    "renderer": true,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/renderer/lib/__tests__/continuousCollection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "boundary": {
        "maxLength": 64,
        "missing": "Native turn boundary required.",
        "nullable": false,
        "privacy": "enum",
        "required": true,
        "type": "string",
        "values": [
          "native-runtime-turn-v1"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "eventType": {
        "maxLength": 16,
        "missing": "Actual delivered terminal type required.",
        "nullable": false,
        "privacy": "enum",
        "required": true,
        "type": "string",
        "values": [
          "done",
          "error"
        ]
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ownerSessionId": {
        "maxLength": 256,
        "missing": "Opaque owner required.",
        "nullable": false,
        "privacy": "public",
        "required": true,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "turnToken": {
        "maxLength": 64,
        "missing": "Exact run-scoped native turn fingerprint required.",
        "nullable": false,
        "privacy": "hashed",
        "required": true,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D12",
    "description": "Actual local renderer terminal broadcast mapped to an opaque run-scoped native turn fingerprint. Raw lifecycle fields remain redacted.",
    "essential": false,
    "id": "desktop-turn.renderer-terminal",
    "lifecycle": {
      "introduced": "journey-observations-v1"
    },
    "measurements": {},
    "module": "desktop.legacy",
    "names": [
      "turn.renderer-terminal"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/performance-trace/renderer-turn-binding.ts",
        "mode": "literal",
        "symbol": "bindRendererTurnObservation"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collectionSdk.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "browserWindowId": {
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "generation": {
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "heapProbeEnabled": {
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "identityStatus": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "collected",
          "unavailable"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "memoryScope": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "process-shared-by-windows"
        ]
      },
      "minimized": {
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "phase": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "observed",
          "sample",
          "shown",
          "hidden",
          "minimized",
          "restored",
          "navigation",
          "loaded",
          "renderer-gone",
          "window-closed",
          "no-longer-owned",
          "collector-stopped"
        ]
      },
      "pid": {
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "processCreatedAt": {
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "role": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "main",
          "secondary-spare",
          "secondary",
          "quota-tray",
          "resource-usage",
          "sidebar-tab",
          "sidebar",
          "cloud-login",
          "recording-preview",
          "remote-desktop",
          "screenshot",
          "screenshot-editor",
          "screenshot-pin",
          "voice-overlay",
          "other-owned"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "visible": {
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "webContentsId": {
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D01",
    "description": "Host-owned continuous window memory and lifecycle inventory. PID and creationTime are host identities. Working set/private commit are process totals shared by windows, not additive window allocation. No title, URL, task identifiers or content. Renderer observers and optional fixed-command heap probes have separate coverage.",
    "essential": false,
    "id": "desktop-window.memory",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "privateCommit": {
        "missing": "explicit-measurement-reason-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "workingSet": {
        "missing": "explicit-measurement-reason-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      }
    },
    "module": "desktop.renderer",
    "names": [
      "window.memory"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/performance-trace/collection-window-memory.ts",
        "mode": "literal",
        "symbol": "startWindowMemoryCollection"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/src/main/performance-trace/__tests__/collectionWindowMemory.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "byteBoundary": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "decoded-utf8",
          "read-buffer"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "contentFingerprint": {
        "maxLength": 64,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "mode": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "async",
          "sync"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "osCacheState": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "unknown"
        ]
      },
      "pathFingerprint": {
        "maxLength": 64,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "readCondition": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "changed-repeat",
          "first-observed",
          "unchanged-repeat"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D12",
    "description": "filesystem.read: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-filesystem-read",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "readBytes": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      }
    },
    "module": "engine.work",
    "names": [
      "filesystem.read"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/work-observation.ts",
        "mode": "literal",
        "symbol": "observeFileRead"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "errorClass": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "conflict",
          "http-error",
          "invalid-request",
          "none",
          "payload-too-large",
          "preparation-error",
          "rate-limit",
          "server-error",
          "transport-or-unknown"
        ]
      },
      "errorReason": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "bad-request-unspecified",
          "body-exceeds",
          "cancelled",
          "operation-conflict",
          "payload-too-large",
          "rate-limit",
          "unspecified",
          "upstream-5xx"
        ]
      },
      "httpStatus": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "mode": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "async",
          "sync"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "outcome": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "completed",
          "end",
          "error",
          "failed",
          "failure",
          "fetch-threw",
          "start",
          "started",
          "success",
          "transport-error",
          "unknown"
        ]
      },
      "pathFingerprint": {
        "maxLength": 64,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D12",
    "description": "filesystem.read.end, filesystem.read.start: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "family": {
      "template": "filesystem.read.{phase}",
      "values": {
        "phase": [
          "end",
          "start"
        ]
      }
    },
    "id": "engine-filesystem-read-span",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "duration": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "engine.work",
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/work-observation.ts",
        "mode": "bounded-family",
        "rationale": "Finite production branches; exact expanded names below, no wildcard. Span names originate from explicit production callsites.",
        "symbol": "observeFileRead"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "errorClass": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "conflict",
          "http-error",
          "invalid-request",
          "none",
          "payload-too-large",
          "preparation-error",
          "rate-limit",
          "server-error",
          "transport-or-unknown"
        ]
      },
      "errorReason": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "bad-request-unspecified",
          "body-exceeds",
          "cancelled",
          "operation-conflict",
          "payload-too-large",
          "rate-limit",
          "unspecified",
          "upstream-5xx"
        ]
      },
      "httpStatus": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "mode": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "async-spawn"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "outcome": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "completed",
          "end",
          "error",
          "failed",
          "failure",
          "fetch-threw",
          "start",
          "started",
          "success",
          "transport-error",
          "unknown"
        ]
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "signature": {
        "maxLength": 64,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D12",
    "description": "git.invocation.end, git.invocation.start: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "family": {
      "template": "git.invocation.{phase}",
      "values": {
        "phase": [
          "end",
          "start"
        ]
      }
    },
    "id": "engine-git-invocation-span",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "duration": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "engine.work",
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/git-snapshot/isolatedGitExec.ts",
        "mode": "bounded-family",
        "rationale": "Finite production branches; exact expanded names below, no wildcard. Span names originate from explicit production callsites.",
        "symbol": "isolatedGitExec"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "inputVersion": {
        "maxLength": 64,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "mode": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "async-spawn"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "signature": {
        "maxLength": 64,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D12",
    "description": "git.result: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-git-result",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "stderrBytes": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "stdoutBytes": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      }
    },
    "module": "engine.work",
    "names": [
      "git.result"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/git-snapshot/isolatedGitExec.ts",
        "mode": "literal",
        "symbol": "isolatedGitExec"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "errorClass": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "conflict",
          "http-error",
          "invalid-request",
          "none",
          "payload-too-large",
          "preparation-error",
          "rate-limit",
          "server-error",
          "transport-or-unknown"
        ]
      },
      "errorReason": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "bad-request-unspecified",
          "body-exceeds",
          "cancelled",
          "operation-conflict",
          "payload-too-large",
          "rate-limit",
          "unspecified",
          "upstream-5xx"
        ]
      },
      "httpStatus": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "layer": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "transport"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "outcome": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "completed",
          "end",
          "error",
          "failed",
          "failure",
          "fetch-threw",
          "start",
          "started",
          "success",
          "transport-error",
          "unknown"
        ]
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D06",
    "description": "http.physical.end: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-http-physical-end",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "duration": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "engine.request",
    "names": [
      "http.physical.end"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/observability.ts",
        "mode": "literal",
        "symbol": "installHttpDiagnostics"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "httpStatus": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "layer": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "transport"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D06",
    "description": "http.physical.headers: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-http-physical-headers",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "timeToHeaders": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "engine.request",
    "names": [
      "http.physical.headers"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/observability.ts",
        "mode": "literal",
        "symbol": "installHttpDiagnostics"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "boundary": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "request-body-sent"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "layer": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "transport"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D06",
    "description": "http.physical.sent: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-http-physical-sent",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "physicalRequestCount": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "engine.request",
    "names": [
      "http.physical.sent"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/observability.ts",
        "mode": "literal",
        "symbol": "installHttpDiagnostics"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "boundary": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "physical-http-request"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "layer": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "transport"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "redirectOrRetryRelation": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "unknown"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D06",
    "description": "http.physical.start: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-http-physical-start",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "contentLength": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "physicalAttemptCount": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "engine.request",
    "names": [
      "http.physical.start"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/observability.ts",
        "mode": "literal",
        "symbol": "installHttpDiagnostics"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "layer": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "transport"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D02",
    "description": "http.proxy-connect: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-http-proxy-connect",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "connectAttempt": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "engine.request",
    "names": [
      "http.proxy-connect"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/observability.ts",
        "mode": "literal",
        "symbol": "installHttpDiagnostics"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "connectionId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ownerSessionId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "retention": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "existing-owner-lifecycle"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D02",
    "description": "mcp.bridge.attach: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-mcp-bridge-attach",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "engine.mcp",
    "names": [
      "mcp.bridge.attach"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/mcp-integrations/codexHttpBridge.ts",
        "mode": "literal",
        "symbol": "dispatchToTransport"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "connectionId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ownerSessionId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D02",
    "description": "mcp.bridge.close: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-mcp-bridge-close",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "engine.mcp",
    "names": [
      "mcp.bridge.close"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/mcp-integrations/codexHttpBridge.ts",
        "mode": "literal",
        "symbol": "dispatchToTransport"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "errorClass": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "conflict",
          "http-error",
          "invalid-request",
          "none",
          "payload-too-large",
          "preparation-error",
          "rate-limit",
          "server-error",
          "transport-or-unknown"
        ]
      },
      "errorReason": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "bad-request-unspecified",
          "body-exceeds",
          "cancelled",
          "operation-conflict",
          "payload-too-large",
          "rate-limit",
          "unspecified",
          "upstream-5xx"
        ]
      },
      "httpStatus": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "outcome": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "completed",
          "end",
          "error",
          "failed",
          "failure",
          "fetch-threw",
          "start",
          "started",
          "success",
          "transport-error",
          "unknown"
        ]
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D02",
    "description": "mcp.bridge.connect.end, mcp.bridge.connect.start: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "family": {
      "template": "mcp.bridge.connect.{phase}",
      "values": {
        "phase": [
          "end",
          "start"
        ]
      }
    },
    "id": "engine-mcp-bridge-connect-span",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "duration": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "engine.mcp",
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/mcp-integrations/codexHttpBridge.ts",
        "mode": "bounded-family",
        "rationale": "Finite production branches; exact expanded names below, no wildcard. Span names originate from explicit production callsites.",
        "symbol": "dispatchToTransport"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "errorClass": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "conflict",
          "http-error",
          "invalid-request",
          "none",
          "payload-too-large",
          "preparation-error",
          "rate-limit",
          "server-error",
          "transport-or-unknown"
        ]
      },
      "errorReason": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "bad-request-unspecified",
          "body-exceeds",
          "cancelled",
          "operation-conflict",
          "payload-too-large",
          "rate-limit",
          "unspecified",
          "upstream-5xx"
        ]
      },
      "httpStatus": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "outcome": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "completed",
          "end",
          "error",
          "failed",
          "failure",
          "fetch-threw",
          "start",
          "started",
          "success",
          "transport-error",
          "unknown"
        ]
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D02",
    "description": "mcp.close.end, mcp.close.start: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "family": {
      "template": "mcp.close.{phase}",
      "values": {
        "phase": [
          "end",
          "start"
        ]
      }
    },
    "id": "engine-mcp-close-span",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "duration": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "engine.mcp",
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/mcp-integrations/computer.ts",
        "mode": "bounded-family",
        "rationale": "Finite production branches; exact expanded names below, no wildcard. Span names originate from explicit production callsites.",
        "symbol": "cleanupComputerDriverSessionEntry"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "errorClass": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "conflict",
          "http-error",
          "invalid-request",
          "none",
          "payload-too-large",
          "preparation-error",
          "rate-limit",
          "server-error",
          "transport-or-unknown"
        ]
      },
      "errorReason": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "bad-request-unspecified",
          "body-exceeds",
          "cancelled",
          "operation-conflict",
          "payload-too-large",
          "rate-limit",
          "unspecified",
          "upstream-5xx"
        ]
      },
      "httpStatus": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "outcome": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "completed",
          "end",
          "error",
          "failed",
          "failure",
          "fetch-threw",
          "start",
          "started",
          "success",
          "transport-error",
          "unknown"
        ]
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D02",
    "description": "mcp.connect.end, mcp.connect.start: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "family": {
      "template": "mcp.connect.{phase}",
      "values": {
        "phase": [
          "end",
          "start"
        ]
      }
    },
    "id": "engine-mcp-connect-span",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "duration": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "engine.mcp",
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/mcp-integrations/computer.ts",
        "mode": "bounded-family",
        "rationale": "Finite production branches; exact expanded names below, no wildcard. Span names originate from explicit production callsites.",
        "symbol": "createCuaMcpSession"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "errorClass": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "conflict",
          "http-error",
          "invalid-request",
          "none",
          "payload-too-large",
          "preparation-error",
          "rate-limit",
          "server-error",
          "transport-or-unknown"
        ]
      },
      "errorReason": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "bad-request-unspecified",
          "body-exceeds",
          "cancelled",
          "operation-conflict",
          "payload-too-large",
          "rate-limit",
          "unspecified",
          "upstream-5xx"
        ]
      },
      "httpStatus": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "mode": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "synchronous"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "outcome": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "completed",
          "end",
          "error",
          "failed",
          "failure",
          "fetch-threw",
          "start",
          "started",
          "success",
          "transport-error",
          "unknown"
        ]
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "schemaKind": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "output"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D03",
    "description": "mcp.schema-compile.end, mcp.schema-compile.start: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "family": {
      "template": "mcp.schema-compile.{phase}",
      "values": {
        "phase": [
          "end",
          "start"
        ]
      }
    },
    "id": "engine-mcp-schema-compile-span",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "duration": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "engine.schema",
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/mcp-integrations/computer.ts",
        "mode": "bounded-family",
        "rationale": "Finite production branches; exact expanded names below, no wildcard. Span names originate from explicit production callsites.",
        "symbol": "createCuaMcpSession"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "confirmedOsExit": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "boolean"
      },
      "connectionId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D02",
    "description": "mcp.stdio.closed: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-mcp-stdio-closed",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "engine.mcp",
    "names": [
      "mcp.stdio.closed"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/bot-import/observed-stdio.ts",
        "mode": "literal",
        "symbol": "finishPending"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "connectionId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "pid": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D02",
    "description": "mcp.stdio.connected: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-mcp-stdio-connected",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "engine.mcp",
    "names": [
      "mcp.stdio.connected"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/bot-import/observed-stdio.ts",
        "mode": "literal",
        "symbol": "start"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "connectionId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "method": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "initialize",
          "tools/call",
          "tools/list"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "pid": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "rpcId": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D12",
    "description": "mcp.stdio.request: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-mcp-stdio-request",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "requestCount": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "engine.mcp",
    "names": [
      "mcp.stdio.request"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/bot-import/observed-stdio.ts",
        "mode": "literal",
        "symbol": "send"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "connectionId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "method": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "initialize",
          "tools/call",
          "tools/list"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "outcome": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "completed",
          "end",
          "error",
          "failed",
          "failure",
          "fetch-threw",
          "start",
          "started",
          "success",
          "transport-error",
          "unknown"
        ]
      },
      "pid": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "rpcId": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D12",
    "description": "mcp.stdio.response: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-mcp-stdio-response",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "duration": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "engine.mcp",
    "names": [
      "mcp.stdio.response"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/bot-import/observed-stdio.ts",
        "mode": "literal",
        "symbol": "start"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "connectionId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "method": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "initialize",
          "tools/call",
          "tools/list"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "reason": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "bounded-call-map-full",
          "bounded-parser-or-unmaterialized-body",
          "capacity",
          "closed-before-response",
          "invalid-identity",
          "missing-call-id",
          "non-json-body",
          "unknown"
        ]
      },
      "rpcId": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D12",
    "description": "mcp.stdio.response-unavailable: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-mcp-stdio-response-unavailable",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "engine.mcp",
    "names": [
      "mcp.stdio.response-unavailable"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/bot-import/observed-stdio.ts",
        "mode": "literal",
        "symbol": "finishPending"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "connectionId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "method": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "initialize",
          "tools/call",
          "tools/list"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "rpcId": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D12",
    "description": "mcp.stdio.send-failed: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-mcp-stdio-send-failed",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "engine.mcp",
    "names": [
      "mcp.stdio.send-failed"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/bot-import/observed-stdio.ts",
        "mode": "literal",
        "symbol": "send"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "connectionId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "errorClass": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "conflict",
          "http-error",
          "invalid-request",
          "none",
          "payload-too-large",
          "preparation-error",
          "rate-limit",
          "server-error",
          "transport-or-unknown"
        ]
      },
      "errorReason": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "bad-request-unspecified",
          "body-exceeds",
          "cancelled",
          "operation-conflict",
          "payload-too-large",
          "rate-limit",
          "unspecified",
          "upstream-5xx"
        ]
      },
      "httpStatus": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "outcome": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "completed",
          "end",
          "error",
          "failed",
          "failure",
          "fetch-threw",
          "start",
          "started",
          "success",
          "transport-error",
          "unknown"
        ]
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D02",
    "description": "mcp.stdio.start.end, mcp.stdio.start.start: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "family": {
      "template": "mcp.stdio.start.{phase}",
      "values": {
        "phase": [
          "end",
          "start"
        ]
      }
    },
    "id": "engine-mcp-stdio-start-span",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "duration": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "engine.mcp",
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/bot-import/observed-stdio.ts",
        "mode": "bounded-family",
        "rationale": "Finite production branches; exact expanded names below, no wildcard. Span names originate from explicit production callsites.",
        "symbol": "start"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D15",
    "description": "observer.request-cost: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-observer-request-cost",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "observerDuration": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "engine.request",
    "names": [
      "observer.request-cost"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/request-observation.ts",
        "mode": "literal",
        "symbol": "observeSerializedRequest"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "boundary": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "native-text-delta"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D10",
    "description": "pi.first-body: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-pi-first-body",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "firstBody": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "engine.pi",
    "names": [
      "pi.first-body"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/agents/pi/event-observation.ts",
        "mode": "literal",
        "symbol": "observePiEvent"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/agents/pi/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "firstSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lastSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "nativeEventType": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "done",
          "error",
          "start",
          "text_delta",
          "text_end",
          "text_start",
          "thinking_delta",
          "thinking_end",
          "thinking_start",
          "toolcall_delta",
          "toolcall_end",
          "toolcall_start",
          "unknown"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "progressSource": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "native-message-update"
        ]
      },
      "runtimeId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D07",
    "description": "pi.message-update.batch: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-pi-message-update-batch",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "messageUpdateCount": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "engine.pi",
    "names": [
      "pi.message-update.batch"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/agents/pi/event-observation.ts",
        "mode": "literal",
        "symbol": "observePiEvent"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/agents/pi/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "boundary": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "before-provider-dispatch"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "errorClass": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "conflict",
          "http-error",
          "invalid-request",
          "none",
          "payload-too-large",
          "preparation-error",
          "rate-limit",
          "server-error",
          "transport-or-unknown"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "outcome": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "completed",
          "end",
          "error",
          "failed",
          "failure",
          "fetch-threw",
          "start",
          "started",
          "success",
          "transport-error",
          "unknown"
        ]
      },
      "preparationSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "providerDispatched": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "boolean"
      },
      "requestCreated": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "boolean"
      },
      "runtimeId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "status": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D12",
    "description": "pi.preparation-end, pi.preparation-start: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "family": {
      "template": "pi.preparation-{phase}",
      "values": {
        "phase": [
          "end",
          "start"
        ]
      }
    },
    "id": "engine-pi-preparation",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "duration": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "engine.pi",
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/agents/pi/collection-receipt.ts",
        "mode": "bounded-family",
        "rationale": "Finite production branches; exact expanded names below, no wildcard. Span names originate from explicit production callsites.",
        "symbol": "collectPiRequestReceipt"
      },
      {
        "file": "packages/maker-core/src/agents/pi/collection-source.ts",
        "mode": "native-boundary",
        "rationale": "Bounded native phase receipts enter collectPiRequestReceipt; prepared/stream/fetch boundaries stay distinct. collection.test.ts evaluates generated source and native executable evidence is retained separately.",
        "symbol": "installWithToolObservation"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/agents/pi/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "cacheMarker": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "absent",
          "ephemeral",
          "unknown"
        ]
      },
      "cacheTtl": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "1h",
          "5m",
          "unknown"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "layer": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "sdk"
        ]
      },
      "logicalRequestId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "order": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "parentAttemptId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "parentRetryAttemptId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "preparationSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "requestSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "runtimeId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "source": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "agent",
          "command",
          "context",
          "delivery",
          "directories",
          "environment",
          "fixed-prefix",
          "host",
          "host-section",
          "identity",
          "image",
          "input",
          "input.assistant",
          "input.developer",
          "input.system",
          "input.tool",
          "input.unknown",
          "input.user",
          "instructions",
          "member-profile",
          "memory",
          "memoryIndex",
          "memoryRules",
          "messages",
          "messages.assistant",
          "messages.developer",
          "messages.system",
          "messages.tool",
          "messages.unknown",
          "messages.user",
          "native",
          "non-text-block",
          "plugins",
          "profile",
          "review",
          "roster",
          "skill",
          "skills",
          "system",
          "tool",
          "tools",
          "top-level",
          "user"
        ]
      },
      "systemCacheHit": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "unknown"
        ]
      },
      "transportAttempt": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D09",
    "description": "pi.request.cache-marker: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-pi-request-cache-marker",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "engine.pi",
    "names": [
      "pi.request.cache-marker"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/agents/pi/collection-receipt.ts",
        "mode": "literal",
        "symbol": "collectPiRequestReceipt"
      },
      {
        "file": "packages/maker-core/src/agents/pi/collection-source.ts",
        "mode": "native-boundary",
        "rationale": "Bounded native phase receipts enter collectPiRequestReceipt; prepared/stream/fetch boundaries stay distinct. collection.test.ts evaluates generated source and native executable evidence is retained separately.",
        "symbol": "installWithToolObservation"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/agents/pi/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "cacheAttribution": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "request-total-not-segment"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "layer": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "sdk"
        ]
      },
      "logicalRequestId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "parentAttemptId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "parentRetryAttemptId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "preparationSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "requestSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "runtimeId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "systemCacheHit": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "unknown"
        ]
      },
      "transportAttempt": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "usageSource": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "native-provider-receipt"
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D09",
    "description": "Provider normalized request-total cache usage; no attribution to prompt segments or proof of system prefix hits.",
    "essential": false,
    "id": "engine-pi-request-cache-usage",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "cacheWriteTokens": {
        "missing": "provider-did-not-return-cache-write",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "cachedTokens": {
        "missing": "provider-did-not-return-cache-read",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "engine.pi",
    "names": [
      "pi.request.cache-usage"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/agents/pi/collection-receipt.ts",
        "mode": "literal",
        "symbol": "collectPiRequestReceipt"
      },
      {
        "file": "packages/maker-core/src/agents/pi/collection-source.ts",
        "mode": "native-boundary",
        "rationale": "Bounded native phase receipts enter collectPiRequestReceipt; prepared/stream/fetch boundaries stay distinct. collection.test.ts evaluates generated source and native executable evidence is retained separately.",
        "symbol": "installWithToolObservation"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/agents/pi/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "layer": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "sdk"
        ]
      },
      "logicalRequestId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "outcome": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "completed",
          "end",
          "error",
          "failed",
          "failure",
          "fetch-threw",
          "start",
          "started",
          "success",
          "transport-error",
          "unknown"
        ]
      },
      "parentAttemptId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "parentRetryAttemptId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "preparationSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "reason": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "bounded-call-map-full",
          "bounded-parser-or-unmaterialized-body",
          "capacity",
          "closed-before-response",
          "invalid-identity",
          "missing-call-id",
          "non-json-body",
          "unknown"
        ]
      },
      "requestSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "runtimeId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "status": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "transportAttempt": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D06",
    "description": "pi.request.failed, pi.request.headers, pi.request.structure-unavailable: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-pi-request-control",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "duration": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "engine.pi",
    "names": [
      "pi.request.failed",
      "pi.request.headers",
      "pi.request.structure-unavailable"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/agents/pi/collection-receipt.ts",
        "mode": "bounded-family",
        "rationale": "Finite production branches; exact expanded names below, no wildcard. Span names originate from explicit production callsites.",
        "symbol": "collectPiRequestReceipt"
      },
      {
        "file": "packages/maker-core/src/agents/pi/collection-source.ts",
        "mode": "native-boundary",
        "rationale": "Bounded native phase receipts enter collectPiRequestReceipt; prepared/stream/fetch boundaries stay distinct. collection.test.ts evaluates generated source and native executable evidence is retained separately.",
        "symbol": "installWithToolObservation"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/agents/pi/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "layer": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "sdk"
        ]
      },
      "logicalRequestId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "parentAttemptId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "parentRetryAttemptId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "preparationSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "requestSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "runtimeId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "transportAttempt": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D08",
    "description": "pi.request.images: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-pi-request-images",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "embeddedImageCount": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "externalImageCount": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "imageBase64Bytes": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "imageDecodedBytes": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      }
    },
    "module": "engine.pi",
    "names": [
      "pi.request.images"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/agents/pi/collection-receipt.ts",
        "mode": "literal",
        "symbol": "collectPiRequestReceipt"
      },
      {
        "file": "packages/maker-core/src/agents/pi/collection-source.ts",
        "mode": "native-boundary",
        "rationale": "Bounded native phase receipts enter collectPiRequestReceipt; prepared/stream/fetch boundaries stay distinct. collection.test.ts evaluates generated source and native executable evidence is retained separately.",
        "symbol": "installWithToolObservation"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/agents/pi/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "layer": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "sdk"
        ]
      },
      "logicalRequestId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "outcome": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "completed",
          "end",
          "error",
          "failed",
          "failure",
          "fetch-threw",
          "start",
          "started",
          "success",
          "transport-error",
          "unknown"
        ]
      },
      "parentAttemptId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "parentRetryAttemptId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "preparationSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "reason": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "bounded-call-map-full",
          "bounded-parser-or-unmaterialized-body",
          "capacity",
          "closed-before-response",
          "invalid-identity",
          "missing-call-id",
          "non-json-body",
          "unknown"
        ]
      },
      "requestSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "runtimeId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "status": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "transportAttempt": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D15",
    "description": "pi.request.observer-cost: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-pi-request-observer-cost",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "duration": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "engine.pi",
    "names": [
      "pi.request.observer-cost"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/agents/pi/collection-receipt.ts",
        "mode": "bounded-family",
        "rationale": "Finite production branches; exact expanded names below, no wildcard. Span names originate from explicit production callsites.",
        "symbol": "collectPiRequestReceipt"
      },
      {
        "file": "packages/maker-core/src/agents/pi/collection-source.ts",
        "mode": "native-boundary",
        "rationale": "Bounded native phase receipts enter collectPiRequestReceipt; prepared/stream/fetch boundaries stay distinct. collection.test.ts evaluates generated source and native executable evidence is retained separately.",
        "symbol": "installWithToolObservation"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/agents/pi/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "byteBoundary": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "actual-fetch-body"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "fingerprint": {
        "maxLength": 64,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "layer": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "sdk"
        ]
      },
      "logicalRequestId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "parentAttemptId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "parentRetryAttemptId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "physicalSend": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "not-exposed-by-fetch"
        ]
      },
      "preparationSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "requestSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "route": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "explicit-proxy",
          "native-route-unavailable",
          "unknown"
        ]
      },
      "runtimeId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "transportAttempt": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D08",
    "description": "pi.request.payload: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-pi-request-payload",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "bodyBytes": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "nativeFetchInvocationCount": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "physicalRequestCount": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "engine.pi",
    "names": [
      "pi.request.payload"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/agents/pi/collection-receipt.ts",
        "mode": "literal",
        "symbol": "collectPiRequestReceipt"
      },
      {
        "file": "packages/maker-core/src/agents/pi/collection-source.ts",
        "mode": "native-boundary",
        "rationale": "Bounded native phase receipts enter collectPiRequestReceipt; prepared/stream/fetch boundaries stay distinct. collection.test.ts evaluates generated source and native executable evidence is retained separately.",
        "symbol": "installWithToolObservation"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/agents/pi/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "boundary": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "actual-runtime-prepare-before-provider-stream",
          "prepared-runtime-reference-before-provider-stream"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "layer": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "sdk"
        ]
      },
      "logicalRequestId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "parentAttemptId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "parentRetryAttemptId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "preparationSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "requestSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "runtimeId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "transportAttempt": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D12",
    "description": "pi.request.preparation: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-pi-request-preparation",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "preparation": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "engine.pi",
    "names": [
      "pi.request.preparation"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/agents/pi/collection-receipt.ts",
        "mode": "literal",
        "symbol": "collectPiRequestReceipt"
      },
      {
        "file": "packages/maker-core/src/agents/pi/collection-source.ts",
        "mode": "native-boundary",
        "rationale": "Bounded native phase receipts enter collectPiRequestReceipt; prepared/stream/fetch boundaries stay distinct. collection.test.ts evaluates generated source and native executable evidence is retained separately.",
        "symbol": "installWithToolObservation"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/agents/pi/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "byteBoundary": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "prepared-object-projection-not-wire"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "requestSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "runtimeId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D12",
    "description": "pi.request.prepared: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-pi-request-prepared",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "messageCount": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "observerProjection": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "preparation": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "projectionBytes": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "toolCount": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "engine.pi",
    "names": [
      "pi.request.prepared"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/agents/pi/index.ts",
        "mode": "literal",
        "symbol": "startSessionPrepared"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/agents/pi/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "effectiveBoundary": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "wire-not-provider-internal"
        ]
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "layer": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "sdk"
        ]
      },
      "logicalRequestId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "modelFingerprint": {
        "maxLength": 64,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "parentAttemptId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "parentRetryAttemptId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "preparationSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "requestSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "requestedReasoning": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "adaptive",
          "disabled",
          "enabled",
          "high",
          "low",
          "max",
          "medium",
          "minimal",
          "none",
          "off",
          "omit",
          "ultra",
          "unknown",
          "xhigh"
        ]
      },
      "runtimeId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "transportAttempt": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "wireReasoning": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "adaptive",
          "disabled",
          "enabled",
          "high",
          "low",
          "max",
          "medium",
          "minimal",
          "none",
          "off",
          "omit",
          "ultra",
          "unknown",
          "xhigh"
        ]
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D10",
    "description": "pi.request.reasoning: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-pi-request-reasoning",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "engine.pi",
    "names": [
      "pi.request.reasoning"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/agents/pi/collection-receipt.ts",
        "mode": "literal",
        "symbol": "collectPiRequestReceipt"
      },
      {
        "file": "packages/maker-core/src/agents/pi/collection-source.ts",
        "mode": "native-boundary",
        "rationale": "Bounded native phase receipts enter collectPiRequestReceipt; prepared/stream/fetch boundaries stay distinct. collection.test.ts evaluates generated source and native executable evidence is retained separately.",
        "symbol": "installWithToolObservation"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/agents/pi/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "blockIndex": {
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "boundary": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "provider-event-arrival-not-internal"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "layer": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "sdk"
        ]
      },
      "logicalRequestId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "pairStatus": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "paired",
          "missing-start",
          "missing-end",
          "clock-invalid"
        ]
      },
      "parentAttemptId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "parentRetryAttemptId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "preparationSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "requestSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "runtimeId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "systemCacheHit": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "unknown"
        ]
      },
      "transportAttempt": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "usageSource": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "native-provider-receipt"
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D10",
    "description": "Pi runtime native thinking-event arrival pair; never supplier internal reasoning time or a cross-clock duration.",
    "essential": false,
    "id": "engine-pi-request-reasoning-timing",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "observedReasoningStreamDuration": {
        "missing": "missing-thinking-start/missing-thinking-end/clock-invalid",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "reasoningDuration": {
        "missing": "provider-internal-duration-not-exposed",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "engine.pi",
    "names": [
      "pi.request.reasoning-timing"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/agents/pi/collection-receipt.ts",
        "mode": "literal",
        "symbol": "collectPiRequestReceipt"
      },
      {
        "file": "packages/maker-core/src/agents/pi/collection-source.ts",
        "mode": "native-boundary",
        "rationale": "Bounded native phase receipts enter collectPiRequestReceipt; prepared/stream/fetch boundaries stay distinct. collection.test.ts evaluates generated source and native executable evidence is retained separately.",
        "symbol": "installWithToolObservation"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/agents/pi/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "cacheMarker": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "absent",
          "ephemeral",
          "unknown"
        ]
      },
      "cacheTtl": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "1h",
          "5m",
          "unknown"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "fingerprint": {
        "maxLength": 64,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "layer": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "sdk"
        ]
      },
      "logicalRequestId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "order": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "parentAttemptId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "parentRetryAttemptId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "preparationSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "requestSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "runtimeId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "source": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "agent",
          "command",
          "context",
          "delivery",
          "directories",
          "environment",
          "fixed-prefix",
          "host",
          "host-section",
          "identity",
          "image",
          "input",
          "input.assistant",
          "input.developer",
          "input.system",
          "input.tool",
          "input.unknown",
          "input.user",
          "instructions",
          "member-profile",
          "memory",
          "memoryIndex",
          "memoryRules",
          "messages",
          "messages.assistant",
          "messages.developer",
          "messages.system",
          "messages.tool",
          "messages.unknown",
          "messages.user",
          "native",
          "non-text-block",
          "plugins",
          "profile",
          "review",
          "roster",
          "skill",
          "skills",
          "system",
          "tool",
          "tools",
          "top-level",
          "user"
        ]
      },
      "systemCacheHit": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "unknown"
        ]
      },
      "transportAttempt": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D09",
    "description": "pi.request.segment: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-pi-request-segment",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "cachedTokens": {
        "missing": "provider-segment-cache-hit-not-exposed",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "utf8Bytes": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      }
    },
    "module": "engine.pi",
    "names": [
      "pi.request.segment"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/agents/pi/collection-receipt.ts",
        "mode": "literal",
        "symbol": "collectPiRequestReceipt"
      },
      {
        "file": "packages/maker-core/src/agents/pi/collection-source.ts",
        "mode": "native-boundary",
        "rationale": "Bounded native phase receipts enter collectPiRequestReceipt; prepared/stream/fetch boundaries stay distinct. collection.test.ts evaluates generated source and native executable evidence is retained separately.",
        "symbol": "installWithToolObservation"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/agents/pi/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "cacheWarmth": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "unknown"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "effectiveBoundary": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "wire-not-provider-internal"
        ]
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "layer": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "sdk"
        ]
      },
      "logicalRequestId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "modelFingerprint": {
        "maxLength": 64,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "modelTransition": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "A-B-A",
          "changed-or-first",
          "same-model"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "parentAttemptId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "parentRetryAttemptId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "preparationSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "requestSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "requestedReasoning": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "adaptive",
          "disabled",
          "enabled",
          "high",
          "low",
          "max",
          "medium",
          "minimal",
          "none",
          "off",
          "omit",
          "ultra",
          "unknown",
          "xhigh"
        ]
      },
      "runtimeId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "systemCacheHit": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "unknown"
        ]
      },
      "toolsetFingerprint": {
        "maxLength": 64,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "transportAttempt": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "wireReasoning": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "adaptive",
          "disabled",
          "enabled",
          "high",
          "low",
          "max",
          "medium",
          "minimal",
          "none",
          "off",
          "omit",
          "ultra",
          "unknown",
          "xhigh"
        ]
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D09",
    "description": "pi.request.structure: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-pi-request-structure",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "toolCount": {
        "missing": "tools-array-not-exposed-or-bounded-parser-unavailable",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "engine.pi",
    "names": [
      "pi.request.structure"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/agents/pi/collection-receipt.ts",
        "mode": "literal",
        "symbol": "collectPiRequestReceipt"
      },
      {
        "file": "packages/maker-core/src/agents/pi/collection-source.ts",
        "mode": "native-boundary",
        "rationale": "Bounded native phase receipts enter collectPiRequestReceipt; prepared/stream/fetch boundaries stay distinct. collection.test.ts evaluates generated source and native executable evidence is retained separately.",
        "symbol": "installWithToolObservation"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/agents/pi/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "layer": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "sdk"
        ]
      },
      "logicalRequestId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "parentAttemptId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "parentRetryAttemptId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "preparationSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "requestSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "runtimeId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "systemCacheHit": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "unknown"
        ]
      },
      "transportAttempt": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "usageSource": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "native-provider-receipt"
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D10",
    "description": "pi.request.usage: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-pi-request-usage",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "cacheReadTokens": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "cacheWriteTokens": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "inputTokens": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "outputTokens": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "reasoningTokens": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "engine.pi",
    "names": [
      "pi.request.usage"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/agents/pi/collection-receipt.ts",
        "mode": "literal",
        "symbol": "collectPiRequestReceipt"
      },
      {
        "file": "packages/maker-core/src/agents/pi/collection-source.ts",
        "mode": "native-boundary",
        "rationale": "Bounded native phase receipts enter collectPiRequestReceipt; prepared/stream/fetch boundaries stay distinct. collection.test.ts evaluates generated source and native executable evidence is retained separately.",
        "symbol": "installWithToolObservation"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/agents/pi/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "boundary": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "assistant-message"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "layer": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "sdk"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "physicalRequests": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "unknown"
        ]
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D06",
    "description": "pi.response.start: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-pi-response-start",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "engine.pi",
    "names": [
      "pi.response.start"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/agents/pi/event-observation.ts",
        "mode": "literal",
        "symbol": "observePiEvent"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/agents/pi/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "errorClass": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "conflict",
          "http-error",
          "invalid-request",
          "none",
          "payload-too-large",
          "preparation-error",
          "rate-limit",
          "server-error",
          "transport-or-unknown"
        ]
      },
      "errorReason": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "bad-request-unspecified",
          "body-exceeds",
          "cancelled",
          "operation-conflict",
          "payload-too-large",
          "rate-limit",
          "unspecified",
          "upstream-5xx"
        ]
      },
      "httpStatus": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "layer": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "sdk"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "physicalRequests": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "unknown"
        ]
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "retryChainId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D06",
    "description": "pi.auto_retry_end, pi.auto_retry_start: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "family": {
      "template": "pi.auto_retry_{phase}",
      "values": {
        "phase": [
          "end",
          "start"
        ]
      }
    },
    "id": "engine-pi-retry",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "attemptOrdinal": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "plannedBackoff": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "engine.pi",
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/agents/pi/event-observation.ts",
        "mode": "bounded-family",
        "rationale": "Finite production branches; exact expanded names below, no wildcard. Span names originate from explicit production callsites.",
        "symbol": "observePiEvent"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/agents/pi/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "productTerminal": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "boolean"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "systemCacheHit": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "unknown"
        ]
      },
      "usageSource": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "native-message"
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D10",
    "description": "pi.usage: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-pi-usage",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "cacheReadTokens": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "cacheWriteTokens": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "inputTokens": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "outputTokens": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "reasoningTokens": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "engine.pi",
    "names": [
      "pi.usage"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/agents/pi/event-observation.ts",
        "mode": "literal",
        "symbol": "observePiEvent"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/agents/pi/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "boundary": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "native-agent-settled"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "productTerminal": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "separate-host-boundary"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D07",
    "description": "pi.usage-settled: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-pi-usage-settled",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "engine.pi",
    "names": [
      "pi.usage-settled"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/agents/pi/event-observation.ts",
        "mode": "literal",
        "symbol": "observePiEvent"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/agents/pi/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "childInstanceId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "confirmedExit": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "boolean"
      },
      "exitCode": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "pid": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "signal": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "SIGABRT",
          "SIGALRM",
          "SIGBREAK",
          "SIGBUS",
          "SIGCHLD",
          "SIGCONT",
          "SIGFPE",
          "SIGHUP",
          "SIGILL",
          "SIGINT",
          "SIGIO",
          "SIGIOT",
          "SIGKILL",
          "SIGPIPE",
          "SIGPOLL",
          "SIGPROF",
          "SIGPWR",
          "SIGQUIT",
          "SIGSEGV",
          "SIGSTKFLT",
          "SIGSTOP",
          "SIGSYS",
          "SIGTERM",
          "SIGTRAP",
          "SIGTSTP",
          "SIGTTIN",
          "SIGTTOU",
          "SIGUNUSED",
          "SIGURG",
          "SIGUSR1",
          "SIGUSR2",
          "SIGVTALRM",
          "SIGWINCH",
          "SIGXCPU",
          "SIGXFSZ"
        ]
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D02",
    "description": "process.exit: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": true,
    "id": "engine-process-exit",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "observedLifetime": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "engine.runtime",
    "names": [
      "process.exit"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/observability.ts",
        "mode": "literal",
        "symbol": "installHttpDiagnostics"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "childInstanceId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "mode": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "async-spawn"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "pid": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "startTimeSource": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "spawn-event-not-os-birth"
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D02",
    "description": "process.spawn: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": true,
    "id": "engine-process-spawn",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "osStartTime": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "engine.runtime",
    "names": [
      "process.spawn"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/observability.ts",
        "mode": "literal",
        "symbol": "installHttpDiagnostics"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "exitCode": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "mode": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "sync-spawn"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "osBirthTime": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "unavailable"
        ]
      },
      "pid": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D12",
    "description": "process.sync-result: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-process-sync-result",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "stderrBytes": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "stdoutBytes": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      }
    },
    "module": "engine.work",
    "names": [
      "process.sync-result"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/work-observation.ts",
        "mode": "literal",
        "symbol": "observeSyncSpawn"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "errorClass": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "conflict",
          "http-error",
          "invalid-request",
          "none",
          "payload-too-large",
          "preparation-error",
          "rate-limit",
          "server-error",
          "transport-or-unknown"
        ]
      },
      "errorReason": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "bad-request-unspecified",
          "body-exceeds",
          "cancelled",
          "operation-conflict",
          "payload-too-large",
          "rate-limit",
          "unspecified",
          "upstream-5xx"
        ]
      },
      "httpStatus": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "outcome": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "completed",
          "end",
          "error",
          "failed",
          "failure",
          "fetch-threw",
          "start",
          "started",
          "success",
          "transport-error",
          "unknown"
        ]
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D12",
    "description": "process.sync-spawn.end, process.sync-spawn.start: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "family": {
      "template": "process.sync-spawn.{phase}",
      "values": {
        "phase": [
          "end",
          "start"
        ]
      }
    },
    "id": "engine-process-sync-spawn-span",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "duration": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "engine.work",
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/work-observation.ts",
        "mode": "bounded-family",
        "rationale": "Finite production branches; exact expanded names below, no wildcard. Span names originate from explicit production callsites.",
        "symbol": "observeSyncSpawn"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "boundary": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "assembly-input-not-final-wire"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "contentFingerprint": {
        "maxLength": 64,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "order": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "source": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "agent",
          "command",
          "context",
          "delivery",
          "directories",
          "environment",
          "fixed-prefix",
          "host",
          "host-section",
          "identity",
          "image",
          "input",
          "input.assistant",
          "input.developer",
          "input.system",
          "input.tool",
          "input.unknown",
          "input.user",
          "instructions",
          "member-profile",
          "memory",
          "memoryIndex",
          "memoryRules",
          "messages",
          "messages.assistant",
          "messages.developer",
          "messages.system",
          "messages.tool",
          "messages.unknown",
          "messages.user",
          "native",
          "non-text-block",
          "plugins",
          "profile",
          "review",
          "roster",
          "skill",
          "skills",
          "system",
          "tool",
          "tools",
          "top-level",
          "user"
        ]
      },
      "sourceFingerprint": {
        "maxLength": 64,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "systemCacheHit": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "unknown"
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D09",
    "description": "prompt.source: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-prompt-source",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "utf8Bytes": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      }
    },
    "module": "engine.work",
    "names": [
      "prompt.source"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/work-observation.ts",
        "mode": "literal",
        "symbol": "observePromptSource"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "attribution": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "single-active-host-reservation",
          "unavailable-or-ambiguous"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "layer": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "transport"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "parentAttemptId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D06",
    "description": "proxy.request.create: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-proxy-request-create",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "bodyBytes": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "physicalAttemptCount": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "engine.proxy",
    "names": [
      "proxy.request.create"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/maker-host/proxy-collection.ts",
        "mode": "literal",
        "symbol": "collectProxyAttempt"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "chunkBoundary": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "node-http-data-buffer-not-sse-or-text"
        ]
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "layer": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "transport"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "outcome": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "completed",
          "end",
          "error",
          "failed",
          "failure",
          "fetch-threw",
          "start",
          "started",
          "success",
          "transport-error",
          "unknown"
        ]
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D06",
    "description": "proxy.request.end: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-proxy-request-end",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "chunkCount": {
        "missing": "not-observed-at-this-proxy-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "duration": {
        "missing": "clock-error-or-missing-attempt-start",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "responseBytes": {
        "missing": "not-observed-at-this-proxy-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      }
    },
    "module": "engine.proxy",
    "names": [
      "proxy.request.end"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/maker-host/proxy-collection.ts",
        "mode": "literal",
        "symbol": "onEnd"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "layer": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "transport"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sse": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "boolean"
      },
      "status": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D06",
    "description": "proxy.request.headers: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-proxy-request-headers",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "engine.proxy",
    "names": [
      "proxy.request.headers"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/maker-host/proxy-collection.ts",
        "mode": "literal",
        "symbol": "onHeaders"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "boundary": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "node-request-finish"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "layer": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "transport"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D06",
    "description": "proxy.request.sent: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-proxy-request-sent",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "physicalRequestCount": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "engine.proxy",
    "names": [
      "proxy.request.sent"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/maker-host/proxy-collection.ts",
        "mode": "literal",
        "symbol": "onSent"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "batchSize": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "consumedSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "phase": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "dequeue",
          "end",
          "enqueue"
        ]
      },
      "producedSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "queueId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "removedSequence": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D07",
    "description": "queue.batch: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-queue-batch",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "ageSamples": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "ageUnavailable": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "depth": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "dequeue": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "enqueue": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "maxDepth": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "maxSampledAge": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "engine.queue",
    "names": [
      "queue.batch"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/agents/shared/async-queue.ts",
        "mode": "literal",
        "symbol": "observe"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "queueId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D07",
    "description": "queue.clear: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-queue-clear",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "discarded": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "engine.queue",
    "names": [
      "queue.clear"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/agents/shared/async-queue.ts",
        "mode": "literal",
        "symbol": "clear"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "cacheRetention": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "long",
          "none",
          "short"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "markerCoverage": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "top-level-and-text-segments"
        ]
      },
      "markerPresent": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "boolean"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "segmentLimitReached": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "boolean"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "systemCacheHit": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "unknown"
        ]
      },
      "topLevelMarkerPresent": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "boolean"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D09",
    "description": "request.cache-conditions: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-request-cache-conditions",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "toolCount": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "engine.request",
    "names": [
      "request.cache-conditions"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/request-observation.ts",
        "mode": "literal",
        "symbol": "observeRequestStructure"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "boundary": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "fetch-invocation"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "layer": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "host",
          "sdk",
          "transport"
        ]
      },
      "logicalRequestRelation": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "known",
          "unknown"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D06",
    "description": "request.dispatch: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-request-dispatch",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "fetchInvocationCount": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "engine.request",
    "names": [
      "request.dispatch"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/request-observation.ts",
        "mode": "literal",
        "symbol": "observeFetch"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "errorClass": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "conflict",
          "http-error",
          "invalid-request",
          "none",
          "payload-too-large",
          "preparation-error",
          "rate-limit",
          "server-error",
          "transport-or-unknown"
        ]
      },
      "errorReason": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "bad-request-unspecified",
          "body-exceeds",
          "cancelled",
          "operation-conflict",
          "payload-too-large",
          "rate-limit",
          "unspecified",
          "upstream-5xx"
        ]
      },
      "httpStatus": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "layer": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "host",
          "sdk",
          "transport"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D06",
    "description": "request.failed: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-request-failed",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "duration": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "engine.request",
    "names": [
      "request.failed"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/request-observation.ts",
        "mode": "literal",
        "symbol": "observeFetch"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "errorClass": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "conflict",
          "http-error",
          "invalid-request",
          "none",
          "payload-too-large",
          "preparation-error",
          "rate-limit",
          "server-error",
          "transport-or-unknown"
        ]
      },
      "errorReason": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "bad-request-unspecified",
          "body-exceeds",
          "cancelled",
          "operation-conflict",
          "payload-too-large",
          "rate-limit",
          "unspecified",
          "upstream-5xx"
        ]
      },
      "httpStatus": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "layer": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "host",
          "sdk",
          "transport"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D06",
    "description": "request.headers: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-request-headers",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "timeToHeaders": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "engine.request",
    "names": [
      "request.headers"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/request-observation.ts",
        "mode": "literal",
        "symbol": "observeFetch"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "imageOrigin": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "unknown"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "source": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "agent",
          "command",
          "context",
          "delivery",
          "directories",
          "environment",
          "final-request-structure",
          "fixed-prefix",
          "host",
          "host-section",
          "identity",
          "image",
          "input",
          "input.assistant",
          "input.developer",
          "input.system",
          "input.tool",
          "input.unknown",
          "input.user",
          "instructions",
          "member-profile",
          "memory",
          "memoryIndex",
          "memoryRules",
          "messages",
          "messages.assistant",
          "messages.developer",
          "messages.system",
          "messages.tool",
          "messages.unknown",
          "messages.user",
          "native",
          "non-text-block",
          "plugins",
          "profile",
          "review",
          "roster",
          "serialized-body-token-scan",
          "skill",
          "skills",
          "system",
          "tool",
          "tools",
          "top-level",
          "user"
        ]
      },
      "traversalComplete": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "boolean"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D08",
    "description": "request.images: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-request-images",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "embeddedImageCount": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "externalImageCount": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "imageBase64Bytes": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "imageDecodedBytes": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      }
    },
    "module": "engine.request",
    "names": [
      "request.images"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/request-observation.ts",
        "mode": "literal",
        "symbol": "observeSerializedRequest"
      },
      {
        "file": "packages/maker-core/src/request-observation.ts",
        "mode": "literal",
        "symbol": "observeRequestStructure"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "boundary": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "sdk-accepted-user-input-not-http"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "dispatchedTextSha256": {
        "maxLength": 64,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "engine": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "claude-code"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "nativeInputIdSha256": {
        "maxLength": 64,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "nativeSessionIdSha256": {
        "maxLength": 64,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ownerSessionId": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sourceInputMissingReason": {
        "maxLength": 64,
        "missing": "Null when local provenance is verified; absent in historical records.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "local-provenance-unavailable-or-invalid"
        ]
      },
      "sourceInputSha256": {
        "maxLength": 64,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D06",
    "description": "Exact accepted Claude SDK input fingerprint binding; not an HTTP request or server acceptance receipt. No text, identifiers or paths retained.",
    "essential": false,
    "id": "engine-request-input-dispatch",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "dispatchedTextBytes": {
        "missing": "mixed-or-unavailable-native-text-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      }
    },
    "module": "engine.request",
    "names": [
      "request.input-dispatch"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/input-dispatch-observation.ts",
        "mode": "literal",
        "symbol": "observeClaudeInputDispatch"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/session.origin.test.ts",
      "apps/desktop/src/main/maker-ipc/__tests__/makerSendTransaction.test.ts",
      "packages/maker-core/src/agents/claude-code/__tests__/plan-mode.test.ts",
      "apps/desktop/scripts/performance-benchmark/real-usage/native-observation.test.mjs"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "compression": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "unknown"
        ]
      },
      "encoding": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "serialized-body-bytes",
          "utf8-serialized-body"
        ]
      },
      "fingerprint": {
        "maxLength": 64,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "imageSource": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "wire-structure"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "knownLimit": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D08",
    "description": "request.payload: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-request-payload",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "bodyBytes": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      }
    },
    "module": "engine.request",
    "names": [
      "request.payload"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/request-observation.ts",
        "mode": "literal",
        "symbol": "observeSerializedRequest"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "attribution": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "wire-field"
        ]
      },
      "byteBoundary": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "decoded-wire-string-utf8"
        ]
      },
      "cacheMarker": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "absent",
          "ephemeral",
          "unknown"
        ]
      },
      "cacheTtl": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "1h",
          "5m",
          "unknown"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "fingerprint": {
        "maxLength": 64,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "order": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "source": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "agent",
          "command",
          "context",
          "delivery",
          "directories",
          "environment",
          "fixed-prefix",
          "host",
          "host-section",
          "identity",
          "image",
          "input",
          "input.assistant",
          "input.developer",
          "input.system",
          "input.tool",
          "input.unknown",
          "input.user",
          "instructions",
          "member-profile",
          "memory",
          "memoryIndex",
          "memoryRules",
          "messages",
          "messages.assistant",
          "messages.developer",
          "messages.system",
          "messages.tool",
          "messages.unknown",
          "messages.user",
          "native",
          "non-text-block",
          "plugins",
          "profile",
          "review",
          "roster",
          "skill",
          "skills",
          "system",
          "tool",
          "tools",
          "top-level",
          "user"
        ]
      },
      "systemCacheHit": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "unknown"
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D09",
    "description": "request.prompt-segment: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-request-prompt-segment",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "utf8Bytes": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      }
    },
    "module": "engine.request",
    "names": [
      "request.prompt-segment"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/request-observation.ts",
        "mode": "literal",
        "symbol": "observeRequestStructure"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "effectiveBoundary": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "outgoing-request-not-provider-internal"
        ]
      },
      "effectiveReasoning": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "adaptive",
          "disabled",
          "enabled",
          "high",
          "low",
          "max",
          "medium",
          "minimal",
          "none",
          "off",
          "omit",
          "unknown",
          "xhigh"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "modelFingerprint": {
        "maxLength": 64,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "reasoningEffortField": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "adaptive",
          "disabled",
          "enabled",
          "high",
          "low",
          "max",
          "medium",
          "minimal",
          "none",
          "off",
          "omit",
          "unknown",
          "xhigh"
        ]
      },
      "requestedReasoning": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "adaptive",
          "disabled",
          "enabled",
          "high",
          "low",
          "max",
          "medium",
          "minimal",
          "none",
          "off",
          "omit",
          "ultra",
          "unknown",
          "xhigh"
        ]
      },
      "selection": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "default",
          "explicit",
          "unknown"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "thinkingType": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "adaptive",
          "disabled",
          "enabled",
          "high",
          "low",
          "max",
          "medium",
          "minimal",
          "none",
          "off",
          "omit",
          "unknown",
          "xhigh"
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "wire": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "anthropic-messages",
          "chat-completions",
          "responses",
          "unknown"
        ]
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D10",
    "description": "request.reasoning: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-request-reasoning",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "thinkingBudgetTokens": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "engine.request",
    "names": [
      "request.reasoning"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/request-observation.ts",
        "mode": "literal",
        "symbol": "observeRequestStructure"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "reason": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "body-not-materialized",
          "bounded-call-map-full",
          "bounded-parser-or-unmaterialized-body",
          "bounded-parser-skipped",
          "capacity",
          "closed-before-response",
          "invalid-identity",
          "missing-call-id",
          "non-json-body",
          "unknown"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "systemCacheHit": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "unknown"
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D09",
    "description": "request.structure-unavailable: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-request-structure-unavailable",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "segments": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "engine.request",
    "names": [
      "request.structure-unavailable"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/request-observation.ts",
        "mode": "literal",
        "symbol": "observeSerializedRequest"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer",
      "fingerprint"
    ],
    "attributes": {
      "boundary": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "final-request-tools"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "fingerprint": {
        "maxLength": 64,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "fingerprintDomain": {
        "maxLength": 256,
        "missing": "Per-run HMAC comparison domain unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D09",
    "description": "request.toolset: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-request-toolset",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "toolsetUtf8Bytes": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      }
    },
    "module": "engine.request",
    "names": [
      "request.toolset"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/request-observation.ts",
        "mode": "literal",
        "symbol": "observeRequestStructure"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "confirmedExit": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "boolean"
      },
      "engine": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "claude-code",
          "codex",
          "pi"
        ]
      },
      "exitCode": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "observedAtUnixMs": {
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "pid": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "processCreationUnixMs": {
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "reason": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "host-unavailable",
          "invalid-receipt",
          "process-exited",
          "probe-failed"
        ]
      },
      "runtimeId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "signal": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "SIGABRT",
          "SIGALRM",
          "SIGBREAK",
          "SIGBUS",
          "SIGCHLD",
          "SIGCONT",
          "SIGFPE",
          "SIGHUP",
          "SIGILL",
          "SIGINT",
          "SIGIO",
          "SIGIOT",
          "SIGKILL",
          "SIGPIPE",
          "SIGPOLL",
          "SIGPROF",
          "SIGPWR",
          "SIGQUIT",
          "SIGSEGV",
          "SIGSTKFLT",
          "SIGSTOP",
          "SIGSYS",
          "SIGTERM",
          "SIGTRAP",
          "SIGTSTP",
          "SIGTTIN",
          "SIGTTOU",
          "SIGUNUSED",
          "SIGURG",
          "SIGUSR1",
          "SIGUSR2",
          "SIGVTALRM",
          "SIGWINCH",
          "SIGXCPU",
          "SIGXFSZ"
        ]
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "startTimeSource": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "node-spawn-event",
          "os-process-creation"
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D02",
    "description": "runtime.create, runtime.disconnect, runtime.error, runtime.exit, runtime.pipes-closed, runtime.release-requested: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": true,
    "family": {
      "template": "runtime.{phase}",
      "values": {
        "phase": [
          "create",
          "disconnect",
          "error",
          "exit",
          "pipes-closed",
          "release-requested",
          "birth-confirmed",
          "birth-unavailable"
        ]
      }
    },
    "id": "engine-runtime-lifecycle",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "birthProbeLatency": {
        "missing": "host-process-birth-not-observed-or-clock-invalid",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "observedLifetime": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "osStartTime": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "engine.runtime",
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/runtime-observation.ts",
        "mode": "bounded-family",
        "rationale": "Finite production branches; exact expanded names below, no wildcard. Span names originate from explicit production callsites.",
        "symbol": "observeRuntimeProcess"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "changed": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "boolean"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "osCacheState": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "unknown"
        ]
      },
      "preparationCondition": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "materialized-or-repaired",
          "verified-existing"
        ]
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "projectionSafe": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "boolean"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D12",
    "description": "skill.prepare.result: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-skill-prepare-result",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "engine.work",
    "names": [
      "skill.prepare.result"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/maker-host/built-in-skills.ts",
        "mode": "literal",
        "symbol": "prepareBuiltInSkills"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "errorClass": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "conflict",
          "http-error",
          "invalid-request",
          "none",
          "payload-too-large",
          "preparation-error",
          "rate-limit",
          "server-error",
          "transport-or-unknown"
        ]
      },
      "errorReason": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "bad-request-unspecified",
          "body-exceeds",
          "cancelled",
          "operation-conflict",
          "payload-too-large",
          "rate-limit",
          "unspecified",
          "upstream-5xx"
        ]
      },
      "httpStatus": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "outcome": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "completed",
          "end",
          "error",
          "failed",
          "failure",
          "fetch-threw",
          "start",
          "started",
          "success",
          "transport-error",
          "unknown"
        ]
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D12",
    "description": "skill.prepare.end, skill.prepare.start: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "family": {
      "template": "skill.prepare.{phase}",
      "values": {
        "phase": [
          "end",
          "start"
        ]
      }
    },
    "id": "engine-skill-prepare-span",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "duration": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "engine.work",
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/maker-host/built-in-skills.ts",
        "mode": "bounded-family",
        "rationale": "Finite production branches; exact expanded names below, no wildcard. Span names originate from explicit production callsites.",
        "symbol": "prepareBuiltInSkills"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "contentRead": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "boolean"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "inputVersion": {
        "maxLength": 64,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "inputVersionKind": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "eligible-file-lstat-metadata-not-content"
        ]
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "source": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "agent",
          "command",
          "context",
          "delivery",
          "directories",
          "environment",
          "existing-status-and-lstat",
          "fixed-prefix",
          "host",
          "host-section",
          "identity",
          "image",
          "input",
          "input.assistant",
          "input.developer",
          "input.system",
          "input.tool",
          "input.unknown",
          "input.user",
          "instructions",
          "member-profile",
          "memory",
          "memoryIndex",
          "memoryRules",
          "messages",
          "messages.assistant",
          "messages.developer",
          "messages.system",
          "messages.tool",
          "messages.unknown",
          "messages.user",
          "native",
          "non-text-block",
          "plugins",
          "profile",
          "review",
          "roster",
          "skill",
          "skills",
          "system",
          "tool",
          "tools",
          "top-level",
          "user"
        ]
      },
      "statusFingerprint": {
        "maxLength": 64,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D12",
    "description": "snapshot.scan.result: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-snapshot-scan-result",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "eligibleFileBytes": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "includedFiles": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "skippedFiles": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "statusEntries": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "untrackedFiles": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "engine.work",
    "names": [
      "snapshot.scan.result"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/git-snapshot/snapshotFileFilter.ts",
        "mode": "literal",
        "symbol": "buildSnapshotFilePlanFromEntries"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "errorClass": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "conflict",
          "http-error",
          "invalid-request",
          "none",
          "payload-too-large",
          "preparation-error",
          "rate-limit",
          "server-error",
          "transport-or-unknown"
        ]
      },
      "errorReason": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "bad-request-unspecified",
          "body-exceeds",
          "cancelled",
          "operation-conflict",
          "payload-too-large",
          "rate-limit",
          "unspecified",
          "upstream-5xx"
        ]
      },
      "httpStatus": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "outcome": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "completed",
          "end",
          "error",
          "failed",
          "failure",
          "fetch-threw",
          "start",
          "started",
          "success",
          "transport-error",
          "unknown"
        ]
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D12",
    "description": "snapshot.scan.end, snapshot.scan.start: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "family": {
      "template": "snapshot.scan.{phase}",
      "values": {
        "phase": [
          "end",
          "start"
        ]
      }
    },
    "id": "engine-snapshot-scan-span",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "duration": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "engine.work",
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/git-snapshot/snapshotFileFilter.ts",
        "mode": "bounded-family",
        "rationale": "Finite production branches; exact expanded names below, no wildcard. Span names originate from explicit production callsites.",
        "symbol": "buildSnapshotFilePlan"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "reason": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "bounded-call-map-full",
          "bounded-parser-or-unmaterialized-body",
          "capacity",
          "closed-before-response",
          "invalid-identity",
          "missing-call-id",
          "non-json-body",
          "unknown"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D12",
    "description": "tool.observation-unavailable: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-tool-observation-unavailable",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "engine.pi",
    "names": [
      "tool.observation-unavailable"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/agents/pi/event-observation.ts",
        "mode": "literal",
        "symbol": "observePiEvent"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/agents/pi/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "boundary": {
        "maxLength": 256,
        "missing": "Boundary required.",
        "nullable": false,
        "privacy": "enum",
        "required": true,
        "type": "string",
        "values": [
          "native-tool-request-to-host-result"
        ]
      },
      "callId": {
        "maxLength": 256,
        "missing": "Native call identity required.",
        "nullable": false,
        "privacy": "public",
        "required": true,
        "type": "string"
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D12",
    "description": "Complete native tool-call request before execution; pair exact callId with tool.result. Not a physical MCP RPC.",
    "essential": false,
    "id": "engine-tool-request",
    "lifecycle": {
      "introduced": "journey-observations-v1"
    },
    "measurements": {},
    "module": "engine.pi",
    "names": [
      "tool.request"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/agents/pi/event-observation.ts",
        "mode": "literal",
        "symbol": "observePiEvent"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/agents/pi/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "byteBoundary": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "converted-result-text-not-wire-body"
        ]
      },
      "callId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "outcome": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "completed",
          "end",
          "error",
          "failed",
          "failure",
          "fetch-threw",
          "start",
          "started",
          "success",
          "transport-error",
          "unknown"
        ]
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "signature": {
        "maxLength": 64,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D12",
    "description": "tool.result: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-tool-result",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "duration": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "resultTextBytes": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      }
    },
    "module": "engine.pi",
    "names": [
      "tool.result"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/agents/pi/event-observation.ts",
        "mode": "literal",
        "symbol": "observePiToolResult"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/agents/pi/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "callId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "executionMode": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "native-tool"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "inputVersion": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "unknown"
        ]
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "signature": {
        "maxLength": 64,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D12",
    "description": "tool.start: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-tool-start",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "engine.pi",
    "names": [
      "tool.start"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/agents/pi/event-observation.ts",
        "mode": "literal",
        "symbol": "observePiEvent"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/agents/pi/__tests__/collection.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "coveragePhase": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "native-turn",
          "terminal-only"
        ]
      },
      "engine": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "claude-code",
          "codex",
          "pi"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "nativeThreadFingerprint": {
        "maxLength": 64,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "nativeTurnFingerprint": {
        "maxLength": 64,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D06",
    "description": "turn.native-accepted: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-turn-native-accepted",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "engine.session",
    "names": [
      "turn.native-accepted"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/turn-observation.ts",
        "mode": "literal",
        "symbol": "onAccepted"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "coveragePhase": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "native-turn",
          "terminal-only"
        ]
      },
      "durationBoundary": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "native-observer-accepted-to-closed"
        ]
      },
      "engine": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "claude-code",
          "codex",
          "pi"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "nativeThreadFingerprint": {
        "maxLength": 64,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "nativeTurnFingerprint": {
        "maxLength": 64,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "toolCountBoundary": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "observed-unique-tool-use-id"
        ]
      },
      "toolCountCoverage": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "complete-native-observer",
          "terminal-only",
          "identity-unavailable",
          "bounded-overflow"
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D07",
    "description": "turn.native-closed: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-turn-native-closed",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "duration": {
        "missing": "clock-error-or-missing-accepted",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "toolCount": {
        "missing": "not-exposed-at-this-boundary-or-bounded-overflow",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "engine.session",
    "names": [
      "turn.native-closed"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/turn-observation.ts",
        "mode": "literal",
        "symbol": "onClosed"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "reason": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "bounded-call-map-full",
          "bounded-parser-or-unmaterialized-body",
          "capacity",
          "closed-before-response",
          "invalid-identity",
          "missing-call-id",
          "non-json-body",
          "unknown"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D06",
    "description": "turn.native-unavailable: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-turn-native-unavailable",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "engine.session",
    "names": [
      "turn.native-unavailable"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/turn-observation.ts",
        "mode": "literal",
        "symbol": "onUnavailable"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "boundary": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "runtime-cumulative-provider-receipt-not-request-delta"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "coveragePhase": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "native-turn",
          "terminal-only"
        ]
      },
      "engine": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "claude-code",
          "codex",
          "pi"
        ]
      },
      "epochFingerprint": {
        "maxLength": 64,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "modelFingerprint": {
        "maxLength": 64,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "nativeThreadFingerprint": {
        "maxLength": 64,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "nativeTurnFingerprint": {
        "maxLength": 64,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "hashed",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "systemCacheHit": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "unknown"
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D10",
    "description": "turn.native-usage: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-turn-native-usage",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "cacheCreateTokens": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "cacheReadTokens": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "inputTokens": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "outputTokens": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "reasoningTokens": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "engine.session",
    "names": [
      "turn.native-usage"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/turn-observation.ts",
        "mode": "literal",
        "symbol": "onEvent"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "engine": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "claude-code",
          "codex",
          "pi"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "outcome": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "completed",
          "end",
          "error",
          "failed",
          "failure",
          "fetch-threw",
          "start",
          "started",
          "success",
          "transport-error",
          "unknown"
        ]
      },
      "ownerSessionId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sessionInstanceId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "stage": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "claude_input_conversion",
          "codex_input_conversion",
          "host_before_provider",
          "input_acceptance",
          "pi_input_conversion",
          "review_intent",
          "vision_bridge"
        ]
      },
      "turnGeneration": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D12",
    "description": "turn.prepare: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-turn-prepare",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "engine.session",
    "names": [
      "turn.prepare"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/session.ts",
        "mode": "literal",
        "symbol": "dispatchSend"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts",
      "packages/maker-shared/src/__tests__/performanceSdk.test.ts",
      "packages/maker-core/src/session.origin.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "definitionVersion": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "product-turn-v1"
        ]
      },
      "durationBoundary": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "session-send-entry-to-product-terminal"
        ]
      },
      "endBoundary": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "product-terminal",
          "cancelled-before-dispatch",
          "dispatch-failed",
          "dispatch-unconfirmed",
          "session-closed"
        ]
      },
      "engine": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "claude-code",
          "codex",
          "pi"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "outcome": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "done",
          "error",
          "cancelled",
          "undispatched",
          "unknown"
        ]
      },
      "ownerSessionId": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "queueDurationBoundary": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "host-queue-enqueue-to-product-terminal"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sessionInstanceId": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "startBoundary": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "session-send-entry",
          "host-queue-enqueue"
        ]
      },
      "toolCountBoundary": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "actual-execution-unique-id"
        ]
      },
      "toolCountCoverage": {
        "maxLength": 256,
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "complete",
          "identity-unavailable",
          "execution-unproven",
          "bounded-overflow"
        ]
      },
      "turnGeneration": {
        "missing": "not-exposed-at-this-boundary",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D07",
    "description": "product-turn-v1: actual Session.send entry and separately proven host enqueue to product terminal; unique executed tool IDs, not native receipt lifetime or model intentions. Unknown execution coverage stays null.",
    "essential": false,
    "id": "engine-turn-product-summary",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "duration": {
        "missing": "explicit-measurement-reason-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "endMonotonicMs": {
        "missing": "explicit-measurement-reason-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "enqueueMonotonicMs": {
        "missing": "explicit-measurement-reason-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "enqueueToTerminalDuration": {
        "missing": "explicit-measurement-reason-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "startMonotonicMs": {
        "missing": "explicit-measurement-reason-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "toolCount": {
        "missing": "explicit-measurement-reason-at-this-boundary",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "engine.session",
    "names": [
      "turn.product-summary"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/product-turn-observation.ts",
        "mode": "literal",
        "symbol": "createProductTurnObservation"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/session.origin.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "engine": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "claude-code",
          "codex",
          "pi"
        ]
      },
      "eventType": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "done",
          "error"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ownerSessionId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sessionInstanceId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "turnGeneration": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D07",
    "description": "turn.product-terminal: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-turn-product-terminal",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "engine.session",
    "names": [
      "turn.product-terminal"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "packages/maker-core/src/session.ts",
        "mode": "literal",
        "symbol": "fanOutEvent"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts",
      "packages/maker-shared/src/__tests__/performanceSdk.test.ts",
      "packages/maker-core/src/session.origin.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "layer": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "host"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "parentAttemptId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "physicalRequests": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "separate-transport-events"
        ]
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "retryCause": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "existing-plan-fallback",
          "initial"
        ]
      },
      "retryChainId": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "wire": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "anthropic-messages",
          "chat-completions",
          "responses",
          "unknown"
        ]
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D06",
    "description": "utility.attempt: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-utility-attempt",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "attemptOrdinal": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "engine.utility",
    "names": [
      "utility.attempt"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/utility-model/requestObservation.ts",
        "mode": "literal",
        "symbol": "dispatch"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "boundary": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "buffered-body-complete",
          "stream-text"
        ]
      },
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D10",
    "description": "utility.first-body: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-utility-first-body",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "firstBody": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "engine.utility",
    "names": [
      "utility.first-body"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/utility-model/requestObservation.ts",
        "mode": "literal",
        "symbol": "body"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "planReasoning": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "adaptive",
          "disabled",
          "effort",
          "enabled",
          "high",
          "low",
          "max",
          "medium",
          "minimal",
          "none",
          "off",
          "omit",
          "ultra",
          "xhigh"
        ]
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "requestedReasoning": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "adaptive",
          "disabled",
          "enabled",
          "high",
          "low",
          "max",
          "medium",
          "minimal",
          "none",
          "off",
          "omit",
          "ultra",
          "unknown",
          "xhigh"
        ]
      },
      "requestedReasoningPresent": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "boolean"
      },
      "selection": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "default",
          "explicit",
          "unknown"
        ]
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D10",
    "description": "utility.selection: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-utility-selection",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "engine.utility",
    "names": [
      "utility.selection"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/utility-model/requestObservation.ts",
        "mode": "literal",
        "symbol": "dispatch"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "errorClass": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "conflict",
          "http-error",
          "invalid-request",
          "none",
          "payload-too-large",
          "preparation-error",
          "rate-limit",
          "server-error",
          "transport-or-unknown"
        ]
      },
      "errorReason": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "bad-request-unspecified",
          "body-exceeds",
          "cancelled",
          "operation-conflict",
          "payload-too-large",
          "rate-limit",
          "unspecified",
          "upstream-5xx"
        ]
      },
      "httpStatus": {
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "layer": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "host"
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "outcome": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "cancelled",
          "completed",
          "end",
          "error",
          "failed",
          "failure",
          "fetch-threw",
          "start",
          "started",
          "success",
          "transport-error",
          "unknown"
        ]
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D06",
    "description": "utility.terminal: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-utility-terminal",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {},
    "module": "engine.utility",
    "names": [
      "utility.terminal"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/utility-model/requestObservation.ts",
        "mode": "literal",
        "symbol": "end"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributeGroups": [
      "identity",
      "writer"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "completeness": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "provider-fields-only",
          "unavailable"
        ]
      },
      "ingestSequence": {
        "missing": "Sink ingress sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sinkId": {
        "maxLength": 256,
        "missing": "Sink identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "systemCacheHit": {
        "maxLength": 256,
        "missing": "Boundary did not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "unknown"
        ]
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "writeSequence": {
        "missing": "Writer sequence unavailable.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "writerId": {
        "maxLength": 256,
        "missing": "Writer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D10",
    "description": "utility.usage: production boundary metadata only; no prompt, tool content, paths, credentials or image data.",
    "essential": false,
    "id": "engine-utility-usage",
    "lifecycle": {
      "introduced": "collection-v1"
    },
    "measurements": {
      "cacheReadTokens": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "cacheWriteTokens": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "inputTokens": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "outputTokens": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "reasoningTokens": {
        "missing": "Not exposed or bounded traversal unavailable; status/missingReason required with null.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "engine.utility",
    "names": [
      "utility.usage"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/src/main/utility-model/requestObservation.ts",
        "mode": "literal",
        "symbol": "usage"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "packages/maker-core/src/observability.test.ts"
    ]
  },
  {
    "attributes": {
      "tool": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D14",
    "description": "Collection-only platform.build.cancel-request; retained measurements are not performance verdicts.",
    "essential": true,
    "id": "platform.build.cancel-request",
    "lifecycle": {
      "introduced": "collection-sdk-v1"
    },
    "measurements": {},
    "module": "build.process",
    "names": [
      "build.cancel-request"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/scripts/performance-benchmark/build-observation.mjs",
        "mode": "adapter",
        "rationale": "observeBuild emit is a local bounded adapter; exact event names occur at the same production function callsites.",
        "symbol": "emit"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/scripts/performance-benchmark/collection-observations.test.mjs"
    ]
  },
  {
    "attributes": {
      "exitCode": {
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "reason": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "remainingObservedProcesses": {
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "signal": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "tool": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D14",
    "description": "Collection-only platform.build.exit; retained measurements are not performance verdicts.",
    "essential": true,
    "id": "platform.build.exit",
    "lifecycle": {
      "introduced": "collection-sdk-v1"
    },
    "measurements": {},
    "module": "build.process",
    "names": [
      "build.exit"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/scripts/performance-benchmark/build-observation.mjs",
        "mode": "adapter",
        "rationale": "observeBuild emit is a local bounded adapter; exact event names occur at the same production function callsites.",
        "symbol": "emit"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/scripts/performance-benchmark/collection-observations.test.mjs"
    ]
  },
  {
    "attributes": {
      "tool": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D14",
    "description": "Collection-only platform.build.observer-cost; retained measurements are not performance verdicts.",
    "essential": true,
    "id": "platform.build.observer-cost",
    "lifecycle": {
      "introduced": "collection-sdk-v1"
    },
    "measurements": {
      "observerBytes": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "observerCpu": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "us"
      }
    },
    "module": "build.process",
    "names": [
      "build.observer-cost"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/scripts/performance-benchmark/build-observation.mjs",
        "mode": "adapter",
        "rationale": "observeBuild emit is a local bounded adapter; exact event names occur at the same production function callsites.",
        "symbol": "emit"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/scripts/performance-benchmark/collection-observations.test.mjs"
    ]
  },
  {
    "attributes": {
      "tool": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D14",
    "description": "Collection-only platform.build.observer-sample; retained measurements are not performance verdicts.",
    "essential": false,
    "id": "platform.build.observer-sample",
    "lifecycle": {
      "introduced": "collection-sdk-v1"
    },
    "measurements": {
      "probeWall": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "build.process",
    "names": [
      "build.observer-sample"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/scripts/performance-benchmark/build-observation.mjs",
        "mode": "adapter",
        "rationale": "observeBuild emit is a local bounded adapter; exact event names occur at the same production function callsites.",
        "symbol": "emit"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/scripts/performance-benchmark/collection-observations.test.mjs"
    ]
  },
  {
    "attributes": {
      "remainingObservedProcesses": {
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "requestedMs": {
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "retainedSubtree": {
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "boolean"
      },
      "tool": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D14",
    "description": "Collection-only platform.build.post-exit-window; retained measurements are not performance verdicts.",
    "essential": true,
    "id": "platform.build.post-exit-window",
    "lifecycle": {
      "introduced": "collection-sdk-v1"
    },
    "measurements": {},
    "module": "build.process",
    "names": [
      "build.post-exit-window"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/scripts/performance-benchmark/build-observation.mjs",
        "mode": "adapter",
        "rationale": "observeBuild emit is a local bounded adapter; exact event names occur at the same production function callsites.",
        "symbol": "emit"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/scripts/performance-benchmark/collection-observations.test.mjs"
    ]
  },
  {
    "attributes": {
      "exitReason": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "observedProcessInstanceId": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "tool": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D14",
    "description": "Collection-only platform.build.process-exit-observed; retained measurements are not performance verdicts.",
    "essential": true,
    "id": "platform.build.process-exit-observed",
    "lifecycle": {
      "introduced": "collection-sdk-v1"
    },
    "measurements": {},
    "module": "build.process",
    "names": [
      "build.process-exit-observed"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/scripts/performance-benchmark/build-observation.mjs",
        "mode": "adapter",
        "rationale": "observeBuild emit is a local bounded adapter; exact event names occur at the same production function callsites.",
        "symbol": "emit"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/scripts/performance-benchmark/collection-observations.test.mjs"
    ]
  },
  {
    "attributes": {
      "ioAccounting": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "process-transfer",
          "proc-physical-bytes",
          "unsupported"
        ]
      },
      "observedProcessInstanceId": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "parentPid": {
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "pid": {
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "processStart": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "tool": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D14",
    "description": "Collection-only platform.build.process-sample; retained measurements are not performance verdicts.",
    "essential": false,
    "id": "platform.build.process-sample",
    "lifecycle": {
      "introduced": "collection-sdk-v1"
    },
    "measurements": {
      "cpuCumulative": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "us"
      },
      "ioRead": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "ioWrite": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "sampleInterval": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "workingSet": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      }
    },
    "module": "build.process",
    "names": [
      "build.process-sample"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/scripts/performance-benchmark/build-observation.mjs",
        "mode": "adapter",
        "rationale": "observeBuild emit is a local bounded adapter; exact event names occur at the same production function callsites.",
        "symbol": "emit"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/scripts/performance-benchmark/collection-observations.test.mjs"
    ]
  },
  {
    "attributeGroups": [
      "identity"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "ioAccounting": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "process-transfer",
          "proc-physical-bytes",
          "unsupported"
        ]
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "observedProcessInstanceId": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "parentPid": {
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "pid": {
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "processStart": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "tool": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D14",
    "description": "Collection-only platform.build.process-start; retained measurements are not performance verdicts.",
    "essential": true,
    "id": "platform.build.process-start",
    "lifecycle": {
      "introduced": "collection-sdk-v1"
    },
    "measurements": {
      "cpuCumulative": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "us"
      },
      "ioRead": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "ioWrite": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "sampleInterval": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "workingSet": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      }
    },
    "module": "build.process",
    "names": [
      "build.process-start"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/scripts/performance-benchmark/build-observation.mjs",
        "mode": "adapter",
        "rationale": "observeBuild emit is a local bounded adapter; exact event names occur at the same production function callsites.",
        "symbol": "emit"
      },
      {
        "file": "apps/desktop/scripts/performance-benchmark/dev-startup-build-plugin.mjs",
        "mode": "adapter",
        "rationale": "The first suite-owned Forge development main transform graph binds its terminal Vite hooks and one PID-filtered Win32_Process receipt to the authorized launch.",
        "symbol": "devStartupBuildPlugin"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/scripts/performance-benchmark/collection-observations.test.mjs",
      "apps/desktop/scripts/performance-benchmark/dev-startup-build.test.mjs"
    ]
  },
  {
    "attributeGroups": [
      "identity"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "reason": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "tool": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D14",
    "description": "Collection-only platform.build.sampling-unavailable; retained measurements are not performance verdicts.",
    "essential": true,
    "id": "platform.build.sampling-unavailable",
    "lifecycle": {
      "introduced": "collection-sdk-v1"
    },
    "measurements": {},
    "module": "build.process",
    "names": [
      "build.sampling-unavailable"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/scripts/performance-benchmark/build-observation.mjs",
        "mode": "adapter",
        "rationale": "observeBuild emit is a local bounded adapter; exact event names occur at the same production function callsites.",
        "symbol": "emit"
      },
      {
        "file": "apps/desktop/scripts/performance-benchmark/dev-startup-build-plugin.mjs",
        "mode": "adapter",
        "rationale": "The first suite-owned Forge development main transform graph binds its terminal Vite hooks and one PID-filtered Win32_Process receipt to the authorized launch.",
        "symbol": "devStartupBuildPlugin"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/scripts/performance-benchmark/collection-observations.test.mjs",
      "apps/desktop/scripts/performance-benchmark/dev-startup-build.test.mjs"
    ]
  },
  {
    "attributes": {
      "parentPid": {
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "pid": {
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "tool": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D14",
    "description": "Collection-only platform.build.spawn; retained measurements are not performance verdicts.",
    "essential": true,
    "id": "platform.build.spawn",
    "lifecycle": {
      "introduced": "collection-sdk-v1"
    },
    "measurements": {
      "osStartTime": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "build.process",
    "names": [
      "build.spawn"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/scripts/performance-benchmark/build-observation.mjs",
        "mode": "adapter",
        "rationale": "observeBuild emit is a local bounded adapter; exact event names occur at the same production function callsites.",
        "symbol": "emit"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/scripts/performance-benchmark/collection-observations.test.mjs"
    ]
  },
  {
    "attributes": {
      "tool": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D14",
    "description": "Collection-only platform.build.start; retained measurements are not performance verdicts.",
    "essential": true,
    "id": "platform.build.start",
    "lifecycle": {
      "introduced": "collection-sdk-v1"
    },
    "measurements": {},
    "module": "build.process",
    "names": [
      "build.start"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/scripts/performance-benchmark/build-observation.mjs",
        "mode": "adapter",
        "rationale": "observeBuild emit is a local bounded adapter; exact event names occur at the same production function callsites.",
        "symbol": "emit"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/scripts/performance-benchmark/collection-observations.test.mjs"
    ]
  },
  {
    "attributes": {
      "appState": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "active",
          "background",
          "inactive",
          "unknown",
          "extension"
        ]
      },
      "state": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "active",
          "background",
          "inactive",
          "unknown",
          "extension"
        ]
      }
    },
    "capability": "D13",
    "description": "Collection-only platform.mobile.app-lifecycle; retained measurements are not performance verdicts.",
    "essential": true,
    "id": "platform.mobile.app-lifecycle",
    "lifecycle": {
      "introduced": "collection-sdk-v1"
    },
    "measurements": {},
    "module": "mobile.lifecycle",
    "names": [
      "app-lifecycle"
    ],
    "platforms": [
      "ios",
      "android"
    ],
    "producers": [
      {
        "file": "apps/mobile/src/debug/performanceObservation.ts",
        "mode": "adapter",
        "rationale": "Single mobile emit boundary; pageSink phase values are page-enter/page-leave; AppState source is bounded native state.",
        "symbol": "emit"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/scripts/performance-benchmark/collection-observations.test.mjs"
    ]
  },
  {
    "attributes": {
      "appState": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "active",
          "background",
          "inactive",
          "unknown",
          "extension"
        ]
      },
      "scope": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D15",
    "description": "Collection-only platform.mobile.cost; retained measurements are not performance verdicts.",
    "essential": true,
    "id": "platform.mobile.cost",
    "lifecycle": {
      "introduced": "collection-sdk-v1"
    },
    "measurements": {
      "observerCpu": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "us"
      },
      "observerWork": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      }
    },
    "module": "mobile.integrity",
    "names": [
      "mobile.observer-cost"
    ],
    "platforms": [
      "ios",
      "android"
    ],
    "producers": [
      {
        "file": "apps/mobile/src/debug/performanceObservation.ts",
        "mode": "adapter",
        "rationale": "Single emit boundary; fixed observer-cost fields.",
        "symbol": "emit"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/scripts/performance-benchmark/collection-observations.test.mjs"
    ]
  },
  {
    "attributes": {
      "appState": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "active",
          "background",
          "inactive",
          "unknown",
          "extension"
        ]
      },
      "reason": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "native-snapshot-pending"
        ]
      }
    },
    "capability": "D15",
    "description": "Collection-only platform.mobile.drop; retained measurements are not performance verdicts.",
    "essential": true,
    "id": "platform.mobile.drop",
    "lifecycle": {
      "introduced": "collection-sdk-v1"
    },
    "measurements": {
      "dropped": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "mobile.integrity",
    "names": [
      "mobile.sample-skipped"
    ],
    "platforms": [
      "ios",
      "android"
    ],
    "producers": [
      {
        "file": "apps/mobile/src/debug/performanceObservation.ts",
        "mode": "adapter",
        "rationale": "Single emit boundary; sample in-flight refusal counts dropped work.",
        "symbol": "emit"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/scripts/performance-benchmark/collection-observations.test.mjs"
    ]
  },
  {
    "attributes": {
      "appState": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "active",
          "background",
          "inactive",
          "unknown",
          "extension"
        ]
      },
      "nativeAvailable": {
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "boolean"
      }
    },
    "capability": "D13",
    "description": "Collection-only platform.mobile.observer-start; retained measurements are not performance verdicts.",
    "essential": true,
    "id": "platform.mobile.observer-start",
    "lifecycle": {
      "introduced": "collection-sdk-v1"
    },
    "measurements": {},
    "module": "mobile.lifecycle",
    "names": [
      "observer-start"
    ],
    "platforms": [
      "ios",
      "android"
    ],
    "producers": [
      {
        "file": "apps/mobile/src/debug/performanceObservation.ts",
        "mode": "adapter",
        "rationale": "Single mobile emit boundary; pageSink phase values are page-enter/page-leave; AppState source is bounded native state.",
        "symbol": "emit"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/scripts/performance-benchmark/collection-observations.test.mjs"
    ]
  },
  {
    "attributes": {
      "appState": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "active",
          "background",
          "inactive",
          "unknown",
          "extension"
        ]
      }
    },
    "capability": "D13",
    "description": "Collection-only platform.mobile.observer-stop; retained measurements are not performance verdicts.",
    "essential": true,
    "id": "platform.mobile.observer-stop",
    "lifecycle": {
      "introduced": "collection-sdk-v1"
    },
    "measurements": {},
    "module": "mobile.lifecycle",
    "names": [
      "observer-stop"
    ],
    "platforms": [
      "ios",
      "android"
    ],
    "producers": [
      {
        "file": "apps/mobile/src/debug/performanceObservation.ts",
        "mode": "adapter",
        "rationale": "Single mobile emit boundary; pageSink phase values are page-enter/page-leave; AppState source is bounded native state.",
        "symbol": "emit"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/scripts/performance-benchmark/collection-observations.test.mjs"
    ]
  },
  {
    "attributes": {
      "appState": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "active",
          "background",
          "inactive",
          "unknown",
          "extension"
        ]
      }
    },
    "capability": "D13",
    "description": "Collection-only platform.mobile.page-enter; retained measurements are not performance verdicts.",
    "essential": true,
    "id": "platform.mobile.page-enter",
    "lifecycle": {
      "introduced": "collection-sdk-v1"
    },
    "measurements": {},
    "module": "mobile.lifecycle",
    "names": [
      "page-enter"
    ],
    "platforms": [
      "ios",
      "android"
    ],
    "producers": [
      {
        "file": "apps/mobile/src/debug/performanceObservation.ts",
        "mode": "adapter",
        "rationale": "Single mobile emit boundary; pageSink phase values are page-enter/page-leave; AppState source is bounded native state.",
        "symbol": "emit"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/scripts/performance-benchmark/collection-observations.test.mjs"
    ]
  },
  {
    "attributes": {
      "appState": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "active",
          "background",
          "inactive",
          "unknown",
          "extension"
        ]
      }
    },
    "capability": "D13",
    "description": "Collection-only platform.mobile.page-leave; retained measurements are not performance verdicts.",
    "essential": true,
    "id": "platform.mobile.page-leave",
    "lifecycle": {
      "introduced": "collection-sdk-v1"
    },
    "measurements": {},
    "module": "mobile.lifecycle",
    "names": [
      "page-leave"
    ],
    "platforms": [
      "ios",
      "android"
    ],
    "producers": [
      {
        "file": "apps/mobile/src/debug/performanceObservation.ts",
        "mode": "adapter",
        "rationale": "Single mobile emit boundary; pageSink phase values are page-enter/page-leave; AppState source is bounded native state.",
        "symbol": "emit"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/scripts/performance-benchmark/collection-observations.test.mjs"
    ]
  },
  {
    "attributes": {
      "appState": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "active",
          "background",
          "inactive",
          "unknown",
          "extension"
        ]
      },
      "exitMissingReason": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "lastExitReason": {
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "lastExitUnixMs": {
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      },
      "nativeBuildId": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "nativePackageIncluded": {
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "boolean"
      },
      "nativeProcessInstanceId": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "observerWallMs": {
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "count",
        "required": false,
        "type": "number"
      }
    },
    "capability": "D13",
    "description": "Collection-only platform.mobile.sample; retained measurements are not performance verdicts.",
    "essential": false,
    "id": "platform.mobile.sample",
    "lifecycle": {
      "introduced": "collection-sdk-v1"
    },
    "measurements": {
      "frames": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "javaHeapBytes": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "jsHeapBytes": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "jsTimerGap": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "maxFrameIntervalMs": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "memoryWarnings": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      },
      "nativeHeapBytes": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "pssBytes": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "refreshHz": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "hz"
      },
      "residentBytes": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "sampleInterval": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "ms"
      },
      "threads": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "mobile.resources",
    "names": [
      "mobile-sample"
    ],
    "platforms": [
      "ios",
      "android"
    ],
    "producers": [
      {
        "file": "apps/mobile/src/debug/performanceObservation.ts",
        "mode": "adapter",
        "rationale": "mobileMeasurements explicitly maps fixed native snapshot numeric fields; native bridge never supplies arbitrary event names.",
        "symbol": "emit"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/scripts/performance-benchmark/collection-observations.test.mjs"
    ]
  },
  {
    "attributeGroups": [
      "identity"
    ],
    "attributes": {
      "captureWindowId": {
        "maxLength": 256,
        "missing": "Capture owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "clockCalibration": {
        "maxLength": 256,
        "missing": "Clock calibration not reported; never infer synchronization.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "lateFromWindow": {
        "missing": "Late classification not reported.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "boolean",
        "values": [
          true,
          false
        ]
      },
      "operationWindowId": {
        "maxLength": 256,
        "missing": "Operation owner unavailable; no current-window substitution.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "phase": {
        "maxLength": 256,
        "missing": "Absent when source does not expose this metadata.",
        "nullable": true,
        "privacy": "enum",
        "required": false,
        "type": "string",
        "values": [
          "build-start",
          "build-failed",
          "build-end",
          "close-bundle"
        ]
      },
      "producerId": {
        "maxLength": 256,
        "missing": "Producer identity unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "sequenceScope": {
        "maxLength": 256,
        "missing": "Legacy producer did not declare counter owner.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      },
      "windowId": {
        "maxLength": 256,
        "missing": "Engine operation owner unavailable.",
        "nullable": true,
        "privacy": "public",
        "required": false,
        "type": "string"
      }
    },
    "capability": "D14",
    "description": "Collection-only platform.vite.stages; retained measurements are not performance verdicts.",
    "essential": false,
    "id": "platform.vite.stages",
    "lifecycle": {
      "introduced": "collection-sdk-v1"
    },
    "measurements": {
      "moduleSourceBytes": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "bytes"
      },
      "modules": {
        "missing": "Explicit measurement status/missingReason identifies platform or trigger availability.",
        "nullable": true,
        "required": false,
        "type": "number",
        "unit": "count"
      }
    },
    "module": "build.vite",
    "names": [
      "vite.build-start",
      "vite.build-failed",
      "vite.build-end",
      "vite.close-bundle"
    ],
    "platforms": [
      "win32",
      "darwin",
      "linux"
    ],
    "producers": [
      {
        "file": "apps/desktop/scripts/performance-benchmark/build-observation-vite.mjs",
        "mode": "adapter",
        "rationale": "Event suffix comes only from buildObservationPlugin fixed stage values; callback envelope has no arbitrary external names.",
        "symbol": "observeViteBuild"
      },
      {
        "file": "apps/desktop/scripts/performance-benchmark/build-observation-vite.mjs",
        "mode": "adapter",
        "rationale": "Opt-in Forge main/renderer wrapper uses buildObservationPlugin fixed four stages; counts transform calls, not unique modules across bundles.",
        "symbol": "configuredViteObservationPlugin"
      },
      {
        "file": "apps/desktop/scripts/performance-benchmark/dev-startup-build-plugin.mjs",
        "mode": "adapter",
        "rationale": "The first suite-owned Forge development main transform graph binds its terminal Vite hooks and one PID-filtered Win32_Process receipt to the authorized launch.",
        "symbol": "devStartupBuildPlugin"
      }
    ],
    "renderer": false,
    "schemaVersion": 1,
    "validation": [
      "apps/desktop/scripts/performance-benchmark/collection-observations.test.mjs",
      "apps/desktop/scripts/performance-benchmark/collection-build-drivers.test.mjs",
      "apps/desktop/scripts/performance-benchmark/dev-startup-build.test.mjs"
    ]
  }
];
