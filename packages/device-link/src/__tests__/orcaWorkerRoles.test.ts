import { expect, it } from "vitest";
import {
  ORCA_WORKER_ROLES_APPLY,
  ORCA_WORKER_ROLES_GET,
  ORCA_WORKER_ROLE_TASK_MAX_LENGTH,
  ORCA_WORKER_ROLES_MAX,
  parseOrcaWorkerRoles,
  parseOrcaWorkerRolesMutation,
} from "../index";
import { REMOTE_INVOKE_ALLOWLIST } from "../allowlist";

const model = {
  agent: "codex",
  agentDeviceId: null,
  model: "gpt-5.5",
  effort: "high",
  fast: false,
  providerId: "openai",
};

it("lets same-account controllers read and change the host's worker roles", () => {
  expect(REMOTE_INVOKE_ALLOWLIST.has(ORCA_WORKER_ROLES_GET)).toBe(true);
  expect(REMOTE_INVOKE_ALLOWLIST.has(ORCA_WORKER_ROLES_APPLY)).toBe(true);
});

it("keeps only known fields and treats unusable remembered values as not remembered", () => {
  expect(
    parseOrcaWorkerRoles({
      roles: [
        { role: " reviewer ", task: "Check the diff", permission: "auto", model, secret: "x" },
        { role: "researcher", task: "  ", permission: "root" },
        { role: "tester", task: "x".repeat(ORCA_WORKER_ROLE_TASK_MAX_LENGTH + 1) },
      ],
      extra: true,
    }),
  ).toEqual({
    roles: [
      { role: "reviewer", task: "Check the diff", permission: "auto", model },
      { role: "researcher" },
      { role: "tester" },
    ],
  });
});

it("rejects lists it cannot represent faithfully", () => {
  expect(() => parseOrcaWorkerRoles(null)).toThrow();
  expect(() => parseOrcaWorkerRoles({ roles: [{ role: "" }] })).toThrow();
  expect(() => parseOrcaWorkerRoles({ roles: [{ role: "x".repeat(33) }] })).toThrow();
  expect(() => parseOrcaWorkerRoles({ roles: [{ role: "a" }, { role: "a" }] })).toThrow("Duplicate");
  expect(() =>
    parseOrcaWorkerRoles({
      roles: Array.from({ length: ORCA_WORKER_ROLES_MAX + 1 }, (_, index) => ({ role: `r${index}` })),
    }),
  ).toThrow();
  expect(() => parseOrcaWorkerRoles({ roles: [{ role: "a", model: { ...model, agent: "gemini" } }] })).toThrow();
});

it("accepts only the two operations a controller may perform", () => {
  expect(parseOrcaWorkerRolesMutation({ kind: "forget", role: "researcher", task: "ignored" })).toEqual({
    kind: "forget",
    role: "researcher",
  });
  expect(parseOrcaWorkerRolesMutation({ kind: "remember", role: "researcher", task: "Read", model })).toEqual({
    kind: "remember",
    role: "researcher",
    task: "Read",
    model,
  });
  expect(() => parseOrcaWorkerRolesMutation({ kind: "replace", roles: [] })).toThrow();
  expect(() => parseOrcaWorkerRolesMutation({ kind: "forget" })).toThrow();
});

const agentModel = { model: "gpt-5.5", effort: "high", fast: false, providerId: null };
const defaults = {
  agent: "codex",
  permission: "bypassPermissions",
  agents: { codex: agentModel, "claude-code": { ...agentModel, model: "claude-opus-4-7" }, pi: { ...agentModel, model: "pi-model" } },
  model,
};

it("returns the host's last-used choice with the roles, and drops it alone when it is malformed", () => {
  expect(parseOrcaWorkerRoles({ roles: [{ role: "tester" }], defaults: { ...defaults, extra: 1 } })).toEqual({
    roles: [{ role: "tester" }],
    defaults,
  });
  const { pi: _pi, ...missingAgent } = defaults.agents;
  for (const broken of [
    { ...defaults, agent: "gemini" },
    { ...defaults, permission: "root" },
    { ...defaults, agents: missingAgent },
    "codex",
  ]) {
    expect(parseOrcaWorkerRoles({ roles: [{ role: "tester" }], defaults: broken })).toEqual({ roles: [{ role: "tester" }] });
  }
});

it("carries the submitted choice on remember and refuses a choice it cannot read", () => {
  const remember = { kind: "remember", role: "tester", permission: "auto" };
  expect(
    parseOrcaWorkerRolesMutation({ ...remember, choice: { agent: "codex", agentModel, route: null, extra: 1 } }),
  ).toEqual({ ...remember, choice: { agent: "codex", agentModel, route: null } });
  expect(parseOrcaWorkerRolesMutation({ ...remember, choice: { agent: "pi", route: model } })).toEqual({
    ...remember,
    choice: { agent: "pi", route: model },
  });
  expect(() => parseOrcaWorkerRolesMutation({ ...remember, choice: { agent: "gemini" } })).toThrow();
  expect(() => parseOrcaWorkerRolesMutation({ ...remember, choice: { agent: "codex", agentModel: { model: "" } } })).toThrow();
});

it("round-trips pluginEngine, custom modelGroup, and attached source routes across roles, defaults, and mutations", () => {
  const pluginEngine = {
    providerId: "acp-plugin:demo:engine",
    model: "engine-pro",
    effort: "high",
    agentDeviceId: null,
    modelGroup: "src:merged:engine-pro",
  };
  const mergedBuiltIn = { ...model, modelGroup: "src:merged:gpt-5.5" };
  expect(
    parseOrcaWorkerRoles({
      roles: [
        { role: "reviewer", pluginEngine },
        { role: "developer", model: mergedBuiltIn },
        { role: "tester", modelGroup: "route-aesthetic" },
      ],
      defaults: { ...defaults, model: undefined, pluginEngine },
    }),
  ).toEqual({
    roles: [
      { role: "reviewer", pluginEngine },
      { role: "developer", model: mergedBuiltIn },
      { role: "tester", modelGroup: "route-aesthetic" },
    ],
    defaults: {
      agent: defaults.agent,
      permission: defaults.permission,
      agents: defaults.agents,
      pluginEngine,
    },
  });
  expect(
    parseOrcaWorkerRolesMutation({
      kind: "remember",
      role: "reviewer",
      pluginEngine,
      choice: { agent: "codex", route: null, pluginEngine, modelGroup: null },
    }),
  ).toEqual({
    kind: "remember",
    role: "reviewer",
    pluginEngine,
    choice: { agent: "codex", route: null, pluginEngine, modelGroup: null },
  });
  expect(
    parseOrcaWorkerRolesMutation({
      kind: "remember",
      role: "tester",
      modelGroup: "route-aesthetic",
      choice: { agent: "codex", route: null, pluginEngine: null, modelGroup: "route-aesthetic" },
    }),
  ).toEqual({
    kind: "remember",
    role: "tester",
    modelGroup: "route-aesthetic",
    choice: { agent: "codex", route: null, pluginEngine: null, modelGroup: "route-aesthetic" },
  });
  expect(() =>
    parseOrcaWorkerRolesMutation({
      kind: "remember",
      role: "reviewer",
      pluginEngine: { providerId: "", model: "engine-pro", agentDeviceId: null },
    }),
  ).toThrow();
  expect(() =>
    parseOrcaWorkerRolesMutation({
      kind: "remember",
      role: "tester",
      choice: { agent: "codex", modelGroup: "   " },
    }),
  ).toThrow();
  expect(() =>
    parseOrcaWorkerRoles({ roles: [{ role: "reviewer", model, pluginEngine }] }),
  ).toThrow("Conflicting");
  expect(() =>
    parseOrcaWorkerRolesMutation({
      kind: "remember",
      role: "reviewer",
      choice: { agent: "codex", route: model, modelGroup: "route-aesthetic" },
    }),
  ).toThrow("Conflicting");
  expect(
    parseOrcaWorkerRoles({
      roles: [{ role: "reviewer" }],
      defaults: { ...defaults, model, pluginEngine },
    }),
  ).toEqual({ roles: [{ role: "reviewer" }] });
});
