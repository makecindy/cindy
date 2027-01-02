import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';
import { GIT_REVIEW_IPC } from './gitReview.js';

const nativeRead = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer', access: 'read',
  nativeOnly: true, documentScope: 'connection', timeoutMs: 120_000 } as const;
const native = { ...nativeRead, access: 'write', awaitsAcceptedWork: true } as const;
const text = { type: 'string' } as const;
const id = { ...text, maxLength: 512, nonBlank: true } as const;
const flag = { type: 'boolean' } as const;
const json = { type: 'json' } as const;
const integer = { type: 'number', integer: true } as const;
const number = { type: 'number' } as const;
const ok = { ...flag, literal: true } as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties }) as const;
const optional = (schema: HostIpcSchema): HostIpcSchema => ({ ...schema, optional: true });
const nullable = (schema: HostIpcSchema): HostIpcSchema => ({ ...schema, nullable: true });
const list = (items: HostIpcSchema) => ({ type: 'array', items }) as const;
const choice = (...values: string[]) => ({ ...text, enum: values }) as const;
const either = (...variants: HostIpcSchema[]): HostIpcSchema => ({ type: 'oneOf', variants });
const preRunHookInput = (agentKinds: string[]) => object({
  description: text, scheduleName: optional(text), workingDir: optional(text), providerId: optional(text),
  modelAgentDeviceId: optional(text), agentKind: optional({ ...text, enum: agentKinds }), model: optional(text),
  targetSessionId: optional(text), resolveBoundSessionRoute: optional(flag), currentCommand: optional(text),
});
const testPreRunHookInput = object({
  command: text, timeoutMs: optional(number), workingDir: optional(text), targetSessionId: optional(text), scheduleName: optional(text),
});
const prCheckDiagnosis = object({
  kind: choice('dns', 'timeout', 'auth', 'rate-limit', 'unknown'),
  host: optional({ ...text, nonBlank: true, maxLength: 253 }),
  device: { ...text, nonBlank: true, maxLength: 256 },
  failures: integer,
  retryAt: integer,
});
const testPreRunHookResult = object({
  status: choice('passed', 'skipped', 'failed', 'timed_out', 'aborted'),
  decision: choice('run', 'skip', 'block'),
  exitCode: nullable(integer),
  durationMs: number,
  stdout: text,
  stderr: text,
  stdoutTruncated: flag,
  stderrTruncated: flag,
  timedOut: flag,
  aborted: flag,
  spawnError: optional(text),
  error: optional(text),
  checkSucceeded: optional(ok),
  nextCheckAt: optional(integer),
  prCheckDiagnosis: optional(prCheckDiagnosis),
});
const testPreRunHookResultV2 = object({
  ...testPreRunHookResult.properties,
  recheckPending: optional(ok),
});
const gitPath = { ...text, maxLength: 4096 };
const files = object({ sessionId: id, targets: list(object({
  path: gitPath, oldPath: { ...gitPath, nullable: true }, source: { ...text, enum: ['staged', 'unstaged'] },
})) });
const discardSnapshot = object({
  status: choice('added', 'modified', 'deleted', 'renamed', 'copied', 'typechange', 'untracked', 'unknown'),
  kind: choice('text', 'binary', 'large-text', 'too-large', 'submodule', 'unrenderable'),
  size: nullable(number),
  oldOid: nullable(text),
  newOid: nullable(text),
  rawPatchSha256: optional(nullable(text)),
  modeOld: optional(nullable(text)),
  modeNew: optional(nullable(text)),
});
const discardFilesV2 = object({
  sessionId: id,
  targets: list(object({
    path: gitPath,
    oldPath: { ...gitPath, nullable: true },
    source: { ...text, enum: ['staged', 'unstaged'] },
    expected: optional(discardSnapshot),
  })),
  expectedRepoRoot: optional(nullable(gitPath)),
  ignoreWhitespace: optional(flag),
});
const repoPath = optional(nullable(gitPath));
const discardFilesV3 = object({ ...discardFilesV2.properties, repoPath });
const discarded = object({
  data: GIT_REVIEW_IPC.find(entry => entry.channel === 'git-review:get')!.result,
  operation: object({ action: { ...text, enum: ['discard'] }, succeeded: list(text),
    failed: list(object({ path: text, error: text, stderr: optional(text) })), partial: flag }),
});
const worker = object({ leadSessionId: id, workerId: id });
const completed = object({ ok, workerId: optional(id) });
const roleAgent = choice('codex', 'claude-code', 'pi');
const rolePermission = choice('auto', 'bypassPermissions');
const fastSetting = either(flag, choice('ultrafast'));
const roleModel = object({
  agent: roleAgent,
  agentDeviceId: nullable(text),
  model: text,
  effort: text,
  fast: fastSetting,
  providerId: nullable(text),
  modelGroup: optional(text),
  routeTaskEffort: optional(nullable(text)),
});
const rolePluginEngine = object({
  providerId: text,
  model: text,
  effort: optional(text),
  agentDeviceId: nullable(text),
  modelGroup: optional(text),
  routeTaskEffort: optional(nullable(text)),
});
const roleAgentModel = object({
  model: text,
  effort: text,
  fast: fastSetting,
  providerId: nullable(text),
});
const roleEntry = object({
  role: id,
  task: optional(text),
  permission: optional(rolePermission),
  model: optional(roleModel),
  pluginEngine: optional(rolePluginEngine),
  modelGroup: optional(text),
  routeTaskEffort: optional(nullable(text)),
});
const roleDefaults = object({
  agent: roleAgent,
  permission: rolePermission,
  agents: object({ codex: roleAgentModel, 'claude-code': roleAgentModel, pi: roleAgentModel }),
  model: optional(roleModel),
  pluginEngine: optional(rolePluginEngine),
  modelGroup: optional(text),
  routeTaskEffort: optional(nullable(text)),
});
const roleChoice = object({
  agent: roleAgent,
  agentModel: optional(roleAgentModel),
  route: optional(nullable(roleModel)),
  pluginEngine: optional(nullable(rolePluginEngine)),
  modelGroup: optional(nullable(text)),
  routeTaskEffort: optional(nullable(text)),
});
const roleMutation = either(
  object({ kind: choice('forget'), role: id }),
  object({
    kind: choice('remember'),
    role: id,
    task: optional(text),
    permission: optional(rolePermission),
    model: optional(nullable(roleModel)),
    pluginEngine: optional(nullable(rolePluginEngine)),
    modelGroup: optional(nullable(text)),
    routeTaskEffort: optional(nullable(text)),
    choice: optional(roleChoice),
  }),
);
const workerRolesResult = object({ roles: list(roleEntry), defaults: optional(roleDefaults) });
const workerPermissionInput = optional(object({ kind: choice('reset'), confirmedFullAccess: optional(flag) }));
const workerPermissionResult = object({
  defaultMode: rolePermission,
  override: nullable(rolePermission),
  canSkipFullAccessConfirmation: optional(ok),
  followsLeadPermissionDefault: optional(ok),
});
const workerCreateInput = object({
  leadSessionId: id,
  role: text,
  label: text,
  agent: optional(choice('claude-code', 'codex', 'pi', 'acp')),
  model: optional(nullable(text)),
  effort: optional(text),
  fast: optional(fastSetting),
  providerId: optional(nullable(text)),
  modelGroup: optional(text),
  routeTaskEffort: optional(nullable(text)),
  executionDeviceId: optional(text),
  agentDeviceId: optional(nullable(text)),
  workingDir: optional(text),
  projectPath: optional(text),
  worktree: optional(object({ sourceBranch: text })),
  workerDialogue: optional(flag),
  workerPermissionMode: optional(rolePermission),
  followsWorkerPermissionDefault: optional(flag),
  initialTask: optional(text),
  botId: optional(text),
});
const workerCreateResult = object({
  ok,
  workerId: id,
  workerSessionId: id,
  softLimitExceeded: flag,
  dispatched: optional(flag),
  dispatchOutcome: optional(json),
});

export const WAVE4_WORKER_LIFECYCLE_IPC: readonly HostIpcEntry[] = [
  { ...native, channel: 'git-review:discard-all', params: [files], result: discarded },
  { ...native, channel: 'git-review:discard-all:v2', params: [discardFilesV2], result: discarded },
  { ...native, channel: 'git-review:discard-all:v3', params: [discardFilesV3], result: discarded },
  { ...native, channel: 'git-review:discard-file', params: [files], result: discarded },
  { ...native, channel: 'git-review:discard-file:v2', params: [discardFilesV2], result: discarded },
  { ...native, channel: 'git-review:discard-file:v3', params: [discardFilesV3], result: discarded },
  { ...native, channel: 'git-review:discard-hunk', params: [object({
    sessionId: id, diff: json, hunkIndex: integer, ignoreWhitespace: optional(flag),
  })], result: discarded },
  { ...native, channel: 'git-review:discard-hunk:v2', params: [object({
    sessionId: id, diff: json, hunkIndex: integer, ignoreWhitespace: optional(flag), repoPath,
  })], result: discarded },
  { ...native, channel: 'git-review:push', params: [object({ sessionId: id, syncBeforePush: optional(flag),
    confirmForce: optional(object({ remoteRef: text, expectedOid: text })) })], result: json },
  { ...native, channel: 'git-review:push:v2', params: [object({ sessionId: id, syncBeforePush: optional(flag),
    confirmForce: optional(object({ remoteRef: text, expectedOid: text })), repoPath })], result: json },
  { ...native, channel: 'maker:schedule:generate-pre-run-hook', params: [preRunHookInput(['claude-code', 'codex'])], result: json },
  { ...native, channel: 'maker:schedule:generate-pre-run-hook:v2', params: [preRunHookInput(['claude-code', 'codex', 'pi'])], result: json },
  { ...native, timeoutMs: 310_000, channel: 'maker:schedule:test-pre-run-hook', params: [testPreRunHookInput], result: testPreRunHookResult },
  { ...native, timeoutMs: 310_000, channel: 'maker:schedule:test-pre-run-hook:v2', params: [testPreRunHookInput], result: testPreRunHookResultV2 },
  { ...native, channel: 'maker:session:disable-orca', params: [id], result: object({ ok }) },
  { ...native, channel: 'maker:set-extra-dirs', params: [id, list(text)], result: { ...list(text), optional: true } },
  { ...native, channel: 'maker:worker-permission-preference', params: [workerPermissionInput], result: workerPermissionResult },
  { ...native, channel: 'maker:worker-roles:apply', params: [roleMutation], result: object({ ok }) },
  { ...nativeRead, channel: 'maker:worker-roles:get', params: [], result: workerRolesResult },
  { ...native, channel: 'maker:worker:acknowledge-done', params: [worker], result: completed },
  { ...native, channel: 'maker:worker:archive', params: [worker], result: completed },
  { ...native, channel: 'maker:worker:create', params: [workerCreateInput], result: workerCreateResult },
  { ...native, channel: 'maker:worker:dispatch-ui-assignment', params: [id, id, text, integer, flag], result: json },
  { ...native, channel: 'process-monitor:terminate-agent', params: [object({ pid: integer, processInstanceId: id })],
    result: object({ pid: integer, kind: text }) },
];
