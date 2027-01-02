import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const native = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer',
  nativeOnly: true, documentScope: 'connection', access: 'write', awaitsAcceptedWork: true } as const;
const text = { type: 'string' } as const;
const integer = { type: 'number', integer: true } as const;
const flag = { type: 'boolean' } as const;
const choice = (...values: string[]) => ({ ...text, enum: values });
const opt = (schema: HostIpcSchema): HostIpcSchema => ({ ...schema, optional: true });
const object = (properties: Record<string, HostIpcSchema>): HostIpcSchema => ({ type: 'object', properties });
const array = (items: HostIpcSchema): HostIpcSchema => ({ type: 'array', items });
const either = (...variants: HostIpcSchema[]): HostIpcSchema => ({ type: 'oneOf', variants });
const feedback = { question: text, answer: text, title: text, body: text, locale: text };
const action = either(object({ kind: choice('none') }), object({ kind: choice('settings-tab'), tab: text }));
const message = object({ id: opt(text), role: choice('user', 'assistant'), content: text, action: opt(action), feedbackDraftId: opt(text) });
const issues = {
  items: array(object({ number: integer, url: text, title: text, type: { ...choice('bug', 'feature'), nullable: true },
    state: choice('open', 'closed', 'unknown'), createdAt: text, updatedAt: { ...text, nullable: true },
    commentCount: { ...integer, nullable: true }, sources: array(choice('github-account', 'cindy-tool')) })),
  githubEnhancement: { ...object({ login: text, source: choice('ghost', 'gh-cli') }), nullable: true },
  degraded: { ...choice('platform-unavailable', 'not-signed-in', 'fetch-failed'), nullable: true }, truncated: flag,
};
const session = object({ id: text, name: text, running: flag });
const blocked = choice('busy', 'operation', 'occupied', 'changed', 'conflict', 'dirty', 'dirtySubmodule', 'diverged', 'missing', 'git');
const status = object({
  current: text, head: text, files: array(text), fingerprint: text, sessions: array(session), occupied: array(text),
  fileDetails: opt({ type: 'record', values: object({ kind: opt(choice('new', 'deleted')), added: opt(integer), removed: opt(integer) }) }),
  linkedWorktrees: opt(array(object({ path: text, branch: text, managed: flag, dirtyFiles: opt(integer), sessions: array(session) }))),
  blocked: opt(blocked), carryAllowed: flag, ignoredCollision: opt(object({ branch: text, paths: array(text) })),
  stashes: array(object({ id: text, branch: text })),
});
const strategy = choice('carry', 'stash');
const receipt = object({ id: text, from: text, to: text, strategy, hadChanges: flag, fetchedCommits: opt(integer), sessions: array(session) });
const pending = object({ pending: { ...flag, literal: true }, operationId: text });
const syncStatus = object({ branch: text, remote: opt(text), remoteBranch: opt(text), remoteRef: opt(text),
  remoteOnly: flag, ahead: integer, behind: integer, dirtyFiles: integer, checkoutPath: opt(text),
  blocked: opt(choice('no-remote', 'missing-remote', 'diverged', 'conflict', 'not-local', 'multiple-checkouts', 'changed')),
  divergedConflict: opt(flag), divergedConflictFiles: opt(array(text)), inProgressOp: opt(flag) });
const agent = opt(choice('claude-code', 'codex', 'pi', 'acp'));
const config = object({ id: text, name: text, prompt: text, cronExpr: text, timezone: opt(text), recurring: opt(flag),
  manual: opt(flag), intervalMs: opt(integer), expireAt: opt(integer), agentKind: agent, modelAgentKind: agent,
  modelAgentDeviceId: opt(text), followTeammateModel: opt(flag), model: opt(text), providerId: opt(text),
  agentDeviceId: opt(text), effort: opt(text), modelGroup: opt(text), fastMode: opt(either(flag, choice('ultrafast'))),
  useWorktree: opt(flag), persistentSession: opt(flag), silentWhenIdle: opt(flag),
  preRunHook: opt(object({ command: text, timeoutMs: opt(integer) })),
  notify: opt(object({ desktop: opt(flag), feishu: opt(flag), wecomGroup: opt(flag) })) });
const pendingImport = object({ workingDir: text, configHash: text, schedules: array(config), removedNames: array(text) });
const reconciled = object({ workingDir: text, inserted: integer, updated: integer, deleted: integer,
  skipped: { ...choice('no-file', 'parse-error', 'migration-incomplete'), nullable: true }, pendingImport: opt(pendingImport) });

const branchPrefInput = object({
  baseRepo: { ...text, nonBlank: true, maxLength: 4096 },
  sourceBranch: { ...text, nonBlank: true, maxLength: 1024 },
});
const branchPrefResult = object({ baseRepo: text, sourceBranch: text, revision: integer });

const taskId = { ...text, nonBlank: true, maxLength: 512 } as const;
const history = { ...native, timeoutMs: 120_000 } as const;

export const WAVE4_SESSION_TOOLS_IPC: readonly HostIpcEntry[] = [
  { ...native, channel: 'maker:apply-new-maker-worktree-branch-pref', params: [branchPrefInput], result: branchPrefResult },
  { ...history, channel: 'maker:get-session-tree', params: [taskId], result: { type: 'json' } },
  { ...native, channel: 'maker:help:ask', params: [object({ messages: array(message), locale: text })],
    result: either(object({ kind: choice('ai'), answer: text, action: opt(action) }), object({ kind: choice('no-answer') })) },
  { ...native, channel: 'maker:help:feedback:create', params: [object(feedback)], result: object({ ...feedback, id: text, createdAt: text }) },
  { ...native, channel: 'maker:issues:list-mine', params: [object({ force: opt(flag) })],
    result: either(object({ ...issues, success: { ...flag, literal: true }, githubEnhancementFailed: flag }),
      object({ ...issues, success: { ...flag, literal: false }, error: choice('stale-account-scope', 'unexpected') })) },
  { ...native, channel: 'maker:maker-memory:reset', params: [], result: object({ removedCount: integer }) },
  { ...native, channel: 'maker:project-automation:pending-imports', params: [], result: array(pendingImport) },
  { ...native, channel: 'maker:project-automation:reconcile', params: [object({ workingDir: text, approvedHash: opt(text) })], result: reconciled },
  { ...native, channel: 'maker:project-automation:remove-schedule', params: [object({ workingDir: text, id: text })], result: reconciled },
  { ...native, channel: 'maker:project-automation:upsert-schedule', params: [object({ workingDir: text, config })], result: reconciled },
  { ...history, channel: 'maker:rewind:preview', params: [taskId, taskId], result: { type: 'json' } },
  { ...native, channel: 'maker:set-writable-dirs',
    params: [taskId, { type: 'array', items: { ...text, nonBlank: true, maxLength: 4096 }, maxItems: 64 }], result: opt(array(text)) },
  { ...native, channel: 'worktree:checkout', params: [either(
    object({ baseRepo: text, action: choice('status'), branch: opt(text) }),
    object({ baseRepo: text, action: choice('switch'), branch: text, expected: text, fingerprint: text, strategy, operationId: text }),
    object({ baseRepo: text, action: choice('undo'), receiptId: text, operationId: text }),
    object({ baseRepo: text, action: choice('restore'), stashId: text, expected: text, operationId: text }),
    object({ baseRepo: text, action: choice('result'), operationId: text }))],
    result: either(object({ status, receipt: opt(receipt), undoApplied: opt(flag), blocked: opt(blocked) }), pending) },
  { ...native, channel: 'worktree:sync-branch', params: [object({ baseRepo: text, branch: text,
    strategy: opt(choice('ff-only', 'rebase')), waitForResult: opt(flag), operationId: opt(text) })],
    result: either(object({ status: syncStatus, updated: integer, syncedMode: opt(choice('ff-only', 'rebase')) }), pending) },
];
