import { describe, expect, it } from "vitest";
import {
  TASK_MIGRATION_CHANNEL,
  TASK_MIGRATION_LOCAL_CHANNEL,
  TASK_MIGRATION_MAX_TRANSCRIPTS,
  PROJECT_READ_BYTES,
  parseTaskMigrationRequest,
} from "../taskMigration.js";
import { REMOTE_INVOKE_ALLOWLIST } from "../allowlist.js";
import {
  isCompletedInvokeRetryableReadChannel,
  isPeerResetRetryableReadChannel,
  resolveRemoteInvokeTimeoutMs,
} from "../invokePolicy.js";

it("limits companion dependency lookups to one identifier and requests tool availability explicitly", () => {
  const request = { action: 'caps', projectCompanion: 'qa-buddy', projectTools: true };
  expect(parseTaskMigrationRequest({ ...request, owner: 'other' })).toEqual(request);
  expect(parseTaskMigrationRequest({ action: 'caps', projectTools: 1 })).toEqual({ action: 'caps' });
  for (const projectCompanion of ['../bad', '', 'a'.repeat(129), 45, ['id']])
    expect(() => parseTaskMigrationRequest({ ...request, projectCompanion })).toThrow('MIGRATION_INVALID_REQUEST');
});

describe("task copy protocol", () => {
  it("keeps negotiated single-task moves separate from project batch capabilities", () => {
    expect(parseTaskMigrationRequest({ action: "caps", peerMove: 1 })).toEqual({ action: "caps", peerMove: 1 });
    expect(parseTaskMigrationRequest({ action: "caps", peerMove: true, projectResume: true })).toEqual({ action: "caps" });
  });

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

it("accepts only project copy actions bound to one source or preview and strips injected paths", () => {
  const token = "1e73eb2a-6553-4c88-bcec-a428d4baaf01";
  const preview = { action: "project-preview", deviceId: "mac", source: "/A", target: null };
  expect(parseTaskMigrationRequest(preview)).toEqual(preview);
  const apply = { action: "project-apply", token, resolution: "keep" };
  expect(parseTaskMigrationRequest({ ...apply, target: "/elsewhere" })).toEqual(apply);
  for (const invalid of [{ ...apply, token: "" }, { ...apply, resolution: "overwrite" },
    { ...preview, deviceId: "bad device" }, { ...preview, source: "/A\0" },
    { action: "project-offer", source: 1 }]) {
    expect(() => parseTaskMigrationRequest(invalid)).toThrow("MIGRATION_INVALID_REQUEST");
  }
  expect(resolveRemoteInvokeTimeoutMs(TASK_MIGRATION_CHANNEL, [{ action: "project-offer" }], "desktop")).toBe(30 * 60_000);
});

it("separates local batch choices from a bounded list of unique source projects", () => {
  const choices = [
    { source: "/one", target: "auto" },
    { source: "/two", target: null },
  ];
  const batch = { action: "project-batch", deviceId: "other", choices };
  expect(parseTaskMigrationRequest(batch)).toEqual(batch);
  for (const invalid of [[], [choices[0], choices[0]], [{ source: "/one" }], [{ source: "/one", target: 1 }]])
    expect(() => parseTaskMigrationRequest({ ...batch, choices: invalid })).toThrow();
  const remote = { action: "project-offers", sources: ["/one", "/two"] };
  expect(parseTaskMigrationRequest({ ...remote, choices })).toEqual(remote);
  for (const offer of [remote, { action: "project-offer", source: "/one" }]) {
    expect(parseTaskMigrationRequest({ ...offer, receiverGit: false })).toEqual({ ...offer, receiverGit: false });
    expect(parseTaskMigrationRequest({ ...offer, receiverGit: "false" })).toEqual(offer);
  }
  expect(parseTaskMigrationRequest({ ...remote, projectHistory: true })).toEqual({ ...remote, projectHistory: true });
  expect(parseTaskMigrationRequest({ ...remote, projectHistory: "true" })).toEqual(remote);
  expect(parseTaskMigrationRequest({ ...remote, projectReplay: true })).toEqual(remote);
  const history = { ...remote, projectHistory: true };
  expect(parseTaskMigrationRequest({ ...history, projectReplay: "true" })).toEqual(history);
  expect(parseTaskMigrationRequest({ ...history, projectReplay: true })).toEqual({ ...history, projectReplay: true });
  for (const sources of [[], ["/one", "/one"], [null], Array.from({ length: 17 }, (_, i) => "/" + i)])
    expect(() => parseTaskMigrationRequest({ ...remote, sources })).toThrow();
});

it("keeps negotiated resume IDs aligned with the projects and rejects invalid or duplicate IDs", () => {
  const transferIds = ["d817728e-60bf-4145-bac7-c651195550e0", "8302625d-17a3-41f1-9df7-9746e9827723"];
  const sources = ["/a", "/b"];
  for (const request of [
    { action: "project-offers", sources, transferIds },
    {
      action: "project-batch",
      choices: sources.map((source) => ({ source, target: "auto" })),
      deviceId: "old",
      transferIds,
    },
  ]) {
    expect(parseTaskMigrationRequest(request)).toEqual(request);
    for (const ids of [[transferIds[0]], [transferIds[1], transferIds[1]], ["../a", transferIds[0]], null])
      expect(() => parseTaskMigrationRequest({ ...request, transferIds: ids })).toThrow();
  }
});

it("binds pull requests to a negotiated batch and accepts only aligned blocks without paths", () => {
  const token = "d817728e-60bf-4145-bac7-c651195550e0";
  const ticket = "c7a890d0-df56-40b9-b298-8f59d3904459";
  const offer = { action: "project-offers", sources: ["/one"], transferIds: [token], pull: true };
  expect(parseTaskMigrationRequest(offer)).toEqual(offer);
  for (const invalid of [{ pull: "true" }, { transferIds: undefined }, { transferIds: [] }])
    expect(() => parseTaskMigrationRequest({ ...offer, ...invalid })).toThrow("MIGRATION_INVALID_REQUEST");
  expect(parseTaskMigrationRequest({ ...offer, projectDelta: true })).toEqual({ ...offer, projectDelta: true });
  const delta = { action: "project-delta", token, tree: 0, mask: "AQ==" };
  expect(parseTaskMigrationRequest({ ...delta, source: "/elsewhere" })).toEqual(delta);
  for (const invalid of [{ token: "a" }, { tree: -1 }, { tree: 128 }, { tree: 1.5 },
    { mask: "../folder" }, { mask: "" }, { mask: "A".repeat(90000) }])
    expect(() => parseTaskMigrationRequest({ ...delta, ...invalid })).toThrow("MIGRATION_INVALID_REQUEST");
  const request = { action: "project-read", token, ticket, offset: PROJECT_READ_BYTES };
  expect(parseTaskMigrationRequest({ ...request, path: "/elsewhere", length: 1000000 })).toEqual(request);
  const release = { action: "project-release", token };
  expect(parseTaskMigrationRequest({ ...release, ticket, moveFiles: true })).toEqual(release);
  for (const invalid of [{ token: "" }, { ticket: "../file" }, { offset: -1 }, { offset: 2 },
    { offset: Number.MAX_SAFE_INTEGER + 1 }, { offset: "0" }])
    expect(() => parseTaskMigrationRequest({ ...request, ...invalid })).toThrow("MIGRATION_INVALID_REQUEST");
});

it("accepts only explicit move consent and strips paths from source completion requests", () => {
  const token = "d817728e-60bf-4145-bac7-c651195550e0";
  const apply = { action: "project-apply", token, resolution: "keep" };
  expect(parseTaskMigrationRequest({ ...apply, moveFiles: "true" })).toEqual(apply);
  expect(parseTaskMigrationRequest({ ...apply, moveFiles: true })).toEqual({ ...apply, moveFiles: true });
  for (const action of ["project-confirm", "project-finish"]) {
    const finish = { action, token };
    expect(parseTaskMigrationRequest({ ...finish, source: "/elsewhere", moveFiles: true })).toEqual(finish);
    expect(() => parseTaskMigrationRequest({ ...finish, token: "../x" })).toThrow();
  }
  const offer = { action: "project-offers", projectHistory: true, sources: ["/tmp/sample"], transferIds: [token] };
  expect(parseTaskMigrationRequest({ ...offer, confirmMove: "true" })).toEqual(offer);
  expect(parseTaskMigrationRequest({ ...offer, confirmMove: true })).toEqual({ ...offer, confirmMove: true });
});
