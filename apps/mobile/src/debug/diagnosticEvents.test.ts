import { describe, expect, it } from "vitest";
import { projectDiagnostic, restoreDiagnosticEvents } from "./diagnosticEvents";
import { createRecoveryDiagnostics, settleMeasuredSnapshot } from "../device-link/recoveryDiagnostics";

describe("local diagnostic privacy boundary", () => {
  it("drops unknown messages and error contents", () => {
    expect(projectDiagnostic(["secret chat content"])).toBeNull();
    expect(
      projectDiagnostic(
        ["relay connection error", new Error("Bearer secret")],
        10,
      ),
    ).toEqual({ at: 10, event: "relay connection error", fields: {} });
  });
  it("keeps recovery enums and numbers without identities or nested payloads", () => {
    expect(
      projectDiagnostic(
        [
          "recovery phase",
          {
            elapsedMs: 123,
            phase: "history",
            outcome: "applied",
            count: 2,
            peer: "private-device",
            connection: Infinity,
            body: "secret",
            url: "https://private",
          },
        ],
        20,
      ),
    ).toEqual({
      at: 20,
      event: "recovery phase",
      fields: {
        elapsedMs: 123,
        phase: "history",
        outcome: "applied",
        count: 2,
      },
    });
  });
  it("preserves only a classified failure on the way into and out of the recovery journal", async () => {
    const cases: [unknown, string][] = [
      ...["INVOKE_TIMEOUT", "PEER_RESET", "LINK_NOT_OPEN", "NOT_CONNECTED", "BACKPRESSURE", "DEVICE_OFFLINE", "ACCESS_REVOKED", "REMOTE_DISABLED"]
        .map((code): [unknown, string] => [Object.assign(new Error("https://private/device"), { code }), "SYNC_" + code]),
      [new Error("[IPC_ERROR] [BACKPRESSURE] private device"), "SYNC_BACKPRESSURE"],
      [{ code: "PEER_RESET", message: "Agent-Net session lost: AGENT_NET_SESSION_BACKLOG" }, "SYNC_BACKPRESSURE"],
      [{ code: "DEVICE_OFFLINE", message: "Agent-Net session UNAUTHORIZED" }, "SYNC_AUTH_EXPIRED"],
      [{ code: "TOKEN_EXPIRED", token: "private" }, "SYNC_AUTH_EXPIRED"],
      [{ status: 401, url: "https://private" }, "SYNC_AUTH_EXPIRED"], [{ statusCode: 403 }, "SYNC_AUTH_EXPIRED"],
      [new DOMException("private", "AbortError"), "SYNC_ABORTED"], [new Error("aborted"), "SYNC_ABORTED"],
      [{ code: "constructor", message: "private", stack: "private" }, "SYNC_FAILED"],
      [null, "SYNC_FAILED"], [Symbol("private"), "SYNC_FAILED"],
      [{ get code(): string { throw new Error("private"); } }, "SYNC_FAILED"],
    ];
    for (const [reason, errorCode] of cases) {
      const events: unknown[] = [];
      const diagnostics = createRecoveryDiagnostics(event => { events.push(event); }, () => 1, () => 0);
      diagnostics.foreground();
      const record = diagnostics.capture("private-device", 1);
      const result = await settleMeasuredSnapshot(Promise.reject(reason), () => true,
        (outcome, code) => record("history", outcome, undefined, code));
      expect(result).toEqual({ status: "rejected", reason });
      const projected = projectDiagnostic(["recovery phase", events[0]], 1);
      expect(projected?.fields).toMatchObject({ phase: "history", outcome: "failed", errorCode });
      expect(restoreDiagnosticEvents([projected])).toEqual([projected]);
      expect(JSON.stringify(events)).not.toContain("private");
    }
    for (const errorCode of ["SYNC_PRIVATE", "SYNC_ABORTED\nprivate", "constructor", "__proto__", { message: "private" }]) {
      const fields = { outcome: "failed", errorCode, cause: "private", stack: "private" };
      const saved = { at: 1, event: "recovery phase", fields: { outcome: "failed" } };
      expect(projectDiagnostic(["recovery phase", fields], 1)).toEqual(saved);
      expect(restoreDiagnosticEvents([{ ...saved, fields }])).toEqual([saved]);
    }
    for (const outcome of ["applied", "superseded", "unknown"]) {
      expect(projectDiagnostic(["recovery phase", { outcome, errorCode: "SYNC_ABORTED" }])?.fields).not.toHaveProperty("errorCode");
    }
  });
  it("keeps a JS error's class and bundle positions, never its text", () => {
    const projected = projectDiagnostic(
      [
        "js error",
        {
          kind: "render",
          name: "TypeError",
          line1: 1,
          column1: 2345678,
          line2: 1,
          column2: -5,
          message: "Cannot read property 'title' of secret chat",
          stack: "at render (address at index.ios.bundle:1:2345678)",
        },
      ],
      30,
    );
    expect(projected).toEqual({
      at: 30,
      event: "js error",
      fields: { kind: "render", name: "TypeError", line1: 1, column1: 2345678, line2: 1 },
    });
    expect(restoreDiagnosticEvents([projected])).toEqual([projected]);
    expect(
      projectDiagnostic(["js error", { kind: "elsewhere", name: "SecretError" }], 31),
    ).toEqual({ at: 31, event: "js error", fields: {} });
  });
  it("never stores interpolated close reasons or request identifiers", () => {
    const events = [
      projectDiagnostic(
        ["device-link disconnected (code=1001, reason=secret, onlineForMs=2)"],
        1,
      ),
      projectDiagnostic(
        ["device-link request timeout private-id elapsed=12ms"],
        2,
      ),
    ];
    expect(JSON.stringify(events)).not.toMatch(/secret|private-id/);
    expect(
      projectDiagnostic(["device-link online (protocol=v1, elapsedMs=200)"], 3)
        ?.fields,
    ).toEqual({ elapsedMs: 200 });
  });
  it("projects structured client errors with strict domain/code validation and strips free-form text", () => {
    const projected = projectDiagnostic(
      [
        "client error",
        {
          domain: "voice",
          code: "ASR_CONNECT_TIMEOUT",
          stage: "handshake",
          status: 504,
          elapsedMs: 3200,
          message: "user transcript secret",
          url: "wss://private.internal?token=abc",
        },
      ],
      40,
    );
    expect(projected).toEqual({
      at: 40,
      event: "client error",
      fields: {
        domain: "voice",
        code: "ASR_CONNECT_TIMEOUT",
        stage: "handshake",
        status: 504,
        elapsedMs: 3200,
      },
    });
    expect(restoreDiagnosticEvents([projected])).toEqual([projected]);

    const rejected = projectDiagnostic(
      [
        "client error",
        {
          domain: "unknown-domain",
          code: "contains spaces and secret",
          stage: "BAD STAGE!",
          status: 9999,
        },
      ],
      41,
    );
    expect(rejected).toEqual({ at: 41, event: "client error", fields: {} });
  });

  it("preserves lagMs on ui thread stall events", () => {
    expect(projectDiagnostic(["ui thread stall", { lagMs: 420, extra: "drop" }], 50)).toEqual({
      at: 50,
      event: "ui thread stall",
      fields: { lagMs: 420 },
    });
  });

  it("revalidates saved fields and bounds history", () => {
    const events = restoreDiagnosticEvents(
      Array.from({ length: 1000 }, (_, at) => ({
        at,
        event: "app started",
        fields: { secret: "token" },
        other: "password",
      })),
    );
    expect(events).toHaveLength(500);
    expect(events[0]).toEqual({ at: 500, event: "app started", fields: {} });
    expect(
      restoreDiagnosticEvents([null, { at: NaN, event: "app started" }]),
    ).toEqual([]);
    expect(JSON.stringify(events)).not.toMatch(/token|password/);
  });
});
