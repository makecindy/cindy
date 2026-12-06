import { describe, expect, it } from "vitest";
import {
  TASK_MIGRATION_CHANNEL,
  TASK_MIGRATION_LOCAL_CHANNEL,
  TASK_MIGRATION_MAX_TRANSCRIPTS,
  parseTaskMigrationRequest,
} from "../taskMigration.js";
import { REMOTE_INVOKE_ALLOWLIST } from "../allowlist.js";
import {
  isCompletedInvokeRetryableReadChannel,
  isPeerResetRetryableReadChannel,
  resolveRemoteInvokeTimeoutMs,
} from "../invokePolicy.js";

describe("task copy protocol", () => {
  it("accepts cancellation confirmation only for a bounded transfer and source identity", () => {
    const request = { action: "cancel-receive", id: "1e73eb2a-6553-4c88-bcec-a428d4bac525", sourceSessionId: "source" };
    expect(parseTaskMigrationRequest({ ...request, workingDir: "/private" })).toEqual(request);
    expect(() => parseTaskMigrationRequest({ ...request, id: "../receipts" })).toThrow();
    expect(() => parseTaskMigrationRequest({ ...request, sourceSessionId: "../tasks" })).toThrow();
  });
  it("accepts a source session estimate without accepting arbitrary paths", () => {
    expect(
      parseTaskMigrationRequest({
        action: "estimate",
        sessionId: "source",
        path: "/private",
      }),
    ).toEqual({ action: "estimate", sessionId: "source" });
    expect(() =>
      parseTaskMigrationRequest({
        action: "estimate",
        sessionId: "../private",
      }),
    ).toThrow();
  });
  it("asks for a changes-only estimate only with an exact true flag", () => {
    expect(
      parseTaskMigrationRequest({
        action: "estimate",
        sessionId: "source",
        changesOnly: true,
      }),
    ).toEqual({ action: "estimate", sessionId: "source", changesOnly: true });
    expect(
      parseTaskMigrationRequest({
        action: "estimate",
        sessionId: "source",
        changesOnly: "yes",
      }),
    ).toEqual({ action: "estimate", sessionId: "source" });
    // Other session actions never carry it.
    expect(
      parseTaskMigrationRequest({
        action: "status",
        sessionId: "source",
        changesOnly: true,
      }),
    ).toEqual({ action: "status", sessionId: "source" });
  });
  it("carries move options on start and drops nothing a move needs", () => {
    const start = {
      action: "start",
      sessionId: "task",
      targetDeviceId: "studio",
      targetProject: null,
    };
    expect(parseTaskMigrationRequest(start)).toEqual(start);
    expect(
      parseTaskMigrationRequest({
        ...start,
        move: { autoContinue: true, whenRunning: "stop", extra: 1 },
      }),
    ).toEqual({ ...start, move: { autoContinue: true, whenRunning: "stop" } });
    expect(
      parseTaskMigrationRequest({ ...start, move: { autoContinue: false } }),
    ).toEqual({ ...start, move: { autoContinue: false } });
    for (const move of [
      null,
      [],
      {},
      { autoContinue: "yes" },
      { autoContinue: true, whenRunning: "later" },
    ])
      expect(() => parseTaskMigrationRequest({ ...start, move })).toThrow();
    expect(
      parseTaskMigrationRequest({ action: "move-info", sessionId: "task" }),
    ).toEqual({ action: "move-info", sessionId: "task" });
  });
  it("cannot dispatch the previous ownership-handoff protocol", () => {
    expect(TASK_MIGRATION_CHANNEL).toBe("maker:task-copy");
    expect(REMOTE_INVOKE_ALLOWLIST.has("maker:task-migration")).toBe(false);
    expect(() =>
      parseTaskMigrationRequest({
        action: "activate",
        id: "01234567-0123-4123-a123-012345678901",
        sourceSessionId: "source",
      }),
    ).toThrow();
  });
  it("accepts only explicit project or dialogue moves on the narrow host action", () => {
    for (const workingDir of [null, "/projects/new", "C:/projects/new"])
      expect(
        parseTaskMigrationRequest({
          action: "move-project",
          sessionId: "task",
          workingDir,
        }),
      ).toEqual({ action: "move-project", sessionId: "task", workingDir });
    for (const workingDir of [undefined, "", "bad\0path", 12])
      expect(() =>
        parseTaskMigrationRequest({
          action: "move-project",
          sessionId: "task",
          workingDir,
        }),
      ).toThrow();
  });
  it("exposes only the narrow remote business channel, without automatic write retries", () => {
    expect(REMOTE_INVOKE_ALLOWLIST.has(TASK_MIGRATION_CHANNEL)).toBe(true);
    expect(REMOTE_INVOKE_ALLOWLIST.has(TASK_MIGRATION_LOCAL_CHANNEL)).toBe(
      false,
    );
    expect(isPeerResetRetryableReadChannel(TASK_MIGRATION_CHANNEL)).toBe(false);
    expect(isCompletedInvokeRetryableReadChannel(TASK_MIGRATION_CHANNEL)).toBe(
      false,
    );
    for (const platform of ["desktop", "mobile"] as const) {
      expect(
        resolveRemoteInvokeTimeoutMs(
          TASK_MIGRATION_CHANNEL,
          [{ action: "receive" }],
          platform,
        ),
      ).toBe(30 * 60_000);
      expect(
        resolveRemoteInvokeTimeoutMs(
          TASK_MIGRATION_CHANNEL,
          [{ action: "status" }],
          platform,
        ),
      ).toBe(30_000);
    }
  });
  it("rejects unsafe identifiers and invalid sizes without a fixed total limit", () => {
    for (const sessionId of ["../other", "", "a/b", "a\\b"])
      expect(() =>
        parseTaskMigrationRequest({
          action: "start",
          sessionId,
          targetDeviceId: "B",
        }),
      ).toThrow();
    const file = { ref: "reference", size: 100, sha256: "a".repeat(64) };
    const receive = {
      action: "receive",
      id: "01234567-0123-4123-a123-012345678901",
      sourceSessionId: "source",
      targetProject: null,
      files: { session: file, manifest: file, workspace: file },
    };
    expect(parseTaskMigrationRequest(receive)).toEqual(receive);
    expect(
      parseTaskMigrationRequest({
        ...receive,
        files: {
          ...receive.files,
          additionalWorkspaces: [{ workspace: file, repository: file }],
        },
      }),
    ).toBeDefined();
    for (const additionalWorkspaces of [
      null,
      {},
      [null],
      [{}],
      [{ workspace: { ...file, size: -1 } }],
    ])
      expect(() =>
        parseTaskMigrationRequest({
          ...receive,
          files: { ...receive.files, additionalWorkspaces },
        }),
      ).toThrow();
    expect(
      parseTaskMigrationRequest({
        ...receive,
        files: {
          ...receive.files,
          session: { ...file, size: 512 * 1024 ** 2 },
          workspace: {
            size: 6 * 1024 ** 3,
            parts: Array.from({ length: 3 }, () => ({
              ...file,
              size: 2 * 1024 ** 3,
            })),
          },
        },
      }),
    ).toBeDefined();
    for (const size of [-1, 0, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
      expect(() =>
        parseTaskMigrationRequest({
          ...receive,
          files: { ...receive.files, workspace: { ...file, size } },
        }),
      ).toThrow();
    expect(() =>
      parseTaskMigrationRequest({
        ...receive,
        files: { ...receive.files, workspace: { size: 101, parts: [file] } },
      }),
    ).toThrow();
    expect(() =>
      parseTaskMigrationRequest({ ...receive, targetProject: "bad\0path" }),
    ).toThrow();
  });
  it("validates native transcripts sent beside the package", () => {
    const file = { ref: "reference", size: 100, sha256: "a".repeat(64) };
    const receive = {
      action: "receive",
      id: "01234567-0123-4123-a123-012345678901",
      sourceSessionId: "source",
      targetProject: null,
      files: { session: file, manifest: file, workspace: file },
    };
    const large = {
      size: 4 * 1024 ** 3,
      parts: [
        { ...file, size: 2 * 1024 ** 3 },
        { ...file, size: 2 * 1024 ** 3 },
      ],
    };
    expect(
      parseTaskMigrationRequest({
        ...receive,
        files: { ...receive.files, transcripts: [file, large] },
      }),
    ).toMatchObject({ files: { transcripts: [file, large] } });
    for (const transcripts of [
      null,
      {},
      [null],
      [{ ...file, size: 0 }],
      [{ size: 101, parts: [file] }],
      Array.from({ length: TASK_MIGRATION_MAX_TRANSCRIPTS + 1 }, () => file),
    ])
      expect(() =>
        parseTaskMigrationRequest({
          ...receive,
          files: { ...receive.files, transcripts },
        }),
      ).toThrow();
    const resources = {
      transferBytes: 1,
      unpackedBytes: 1,
      contextBytes: 1,
      manifestBytes: 1,
      repositoryBytes: 0,
      entries: 1,
    };
    for (const transcriptBytes of [undefined, 0, 900 * 1024 ** 2])
      expect(
        parseTaskMigrationRequest({
          action: "preflight",
          targetProject: null,
          resources: { ...resources, transcriptBytes },
        }),
      ).toBeDefined();
    for (const transcriptBytes of [-1, 1.5, "1"])
      expect(() =>
        parseTaskMigrationRequest({
          action: "preflight",
          targetProject: null,
          resources: { ...resources, transcriptBytes },
        }),
      ).toThrow();
  });
});
