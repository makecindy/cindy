// Generated.
export const rendererPerformanceCatalog = {
  "db.delivery": {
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
    "essential": false,
    "id": "desktop-db.delivery",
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
    "module": "desktop.database"
  },
  "db.render-proxy": {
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
    "essential": false,
    "id": "desktop-db.render-proxy",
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
    "module": "desktop.database"
  },
  "db.result-accepted": {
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
    "essential": false,
    "id": "desktop-db.result-accepted",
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
    "module": "desktop.database"
  },
  "input.handler": {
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
    "essential": false,
    "id": "desktop-input.handler",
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
    "module": "desktop.renderer"
  },
  "input.raf-proxy": {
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
    "essential": false,
    "id": "desktop-input.raf-proxy",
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
    "module": "desktop.renderer"
  },
  "renderer.heartbeat": {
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
    "essential": true,
    "id": "desktop-renderer.heartbeat",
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
    "module": "desktop.renderer"
  },
  "renderer.message-cache": {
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
    "essential": false,
    "id": "desktop-renderer.message-cache",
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
    "module": "desktop.renderer"
  },
  "renderer.message-cache-release": {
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
    "essential": false,
    "id": "desktop-renderer.message-cache-release",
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
    "module": "desktop.renderer"
  },
  "renderer.resource": {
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
    "essential": false,
    "id": "desktop-renderer.resource",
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
    "module": "desktop.renderer"
  },
  "stream.commit": {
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
    "essential": false,
    "id": "desktop-stream.commit",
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
    "module": "desktop.stream"
  },
  "stream.dom-proxy": {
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
    "essential": false,
    "id": "desktop-stream.dom-proxy",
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
    "module": "desktop.stream"
  },
  "stream.enqueue": {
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
    "essential": false,
    "id": "desktop-stream.enqueue",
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
    "module": "desktop.stream"
  },
  "stream.flush": {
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
    "essential": false,
    "id": "desktop-stream.flush",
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
    "module": "desktop.stream"
  },
  "stream.parse": {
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
    "essential": false,
    "id": "desktop-stream.parse",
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
    "module": "desktop.stream"
  },
  "stream.recv": {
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
    "essential": false,
    "id": "desktop-stream.recv",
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
    "module": "desktop.stream"
  },
  "stream.skipped": {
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
    "essential": false,
    "id": "desktop-stream.skipped",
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
    "module": "desktop.stream"
  },
  "stream.store": {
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
    "essential": false,
    "id": "desktop-stream.store",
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
    "module": "desktop.stream"
  },
  "stream.terminal": {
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
    "essential": false,
    "id": "desktop-stream.terminal",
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
    "module": "desktop.stream"
  }
} as const;
