import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';
import { GIT_REVIEW_IPC } from './gitReview.js';

const native = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer', access: 'write',
  nativeOnly: true, documentScope: 'connection', awaitsAcceptedWork: true, timeoutMs: 120_000 } as const;
const text = { type: 'string' } as const;
const id = { ...text, maxLength: 512, nonBlank: true } as const;
const flag = { type: 'boolean' } as const;
const json = { type: 'json' } as const;
const integer = { type: 'number', integer: true } as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties }) as const;
const optional = (schema: HostIpcSchema) => ({ ...schema, optional: true });
const list = (items: HostIpcSchema) => ({ type: 'array', items }) as const;
const preRunHookInput = (agentKinds: string[]) => object({
  description: text, scheduleName: optional(text), workingDir: optional(text), providerId: optional(text),
  modelAgentDeviceId: optional(text), agentKind: optional({ ...text, enum: agentKinds }), model: optional(text),
  targetSessionId: optional(text), resolveBoundSessionRoute: optional(flag), currentCommand: optional(text),
});
const gitPath = { ...text, maxLength: 4096 };
const files = object({ sessionId: id, targets: list(object({
  path: gitPath, oldPath: { ...gitPath, nullable: true }, source: { ...text, enum: ['staged', 'unstaged'] },
})) });
const discarded = object({
  data: GIT_REVIEW_IPC.find(entry => entry.channel === 'git-review:get')!.result,
  operation: object({ action: { ...text, enum: ['discard'] }, succeeded: list(text),
    failed: list(object({ path: text, error: text, stderr: optional(text) })), partial: flag }),
});
const worker = object({ leadSessionId: id, workerId: id });
const ok = { ...flag, literal: true } as const;
const completed = object({ ok, workerId: optional(id) });

export const WAVE4_WORKER_LIFECYCLE_IPC: readonly HostIpcEntry[] = [
  { ...native, channel: 'git-review:discard-all', params: [files], result: discarded },
  { ...native, channel: 'git-review:discard-file', params: [files], result: discarded },
  { ...native, channel: 'git-review:discard-hunk', params: [object({
    sessionId: id, diff: json, hunkIndex: integer, ignoreWhitespace: optional(flag),
  })], result: discarded },
  { ...native, channel: 'git-review:push', params: [object({ sessionId: id, syncBeforePush: optional(flag),
    confirmForce: optional(object({ remoteRef: text, expectedOid: text })) })], result: json },
  { ...native, channel: 'maker:schedule:generate-pre-run-hook', params: [preRunHookInput(['claude-code', 'codex'])], result: json },
  { ...native, channel: 'maker:schedule:generate-pre-run-hook:v2', params: [preRunHookInput(['claude-code', 'codex', 'pi'])], result: json },
  { ...native, channel: 'maker:session:disable-orca', params: [id], result: object({ ok }) },
  { ...native, channel: 'maker:set-extra-dirs', params: [id, list(text)], result: { ...list(text), optional: true } },
  { ...native, channel: 'maker:worker:acknowledge-done', params: [worker], result: completed },
  { ...native, channel: 'maker:worker:archive', params: [worker], result: completed },
  { ...native, channel: 'maker:worker:dispatch-ui-assignment', params: [id, id, text, integer, flag], result: json },
  { ...native, channel: 'process-monitor:terminate-agent', params: [object({ pid: integer, processInstanceId: id })],
    result: object({ pid: integer, kind: text }) },
];
