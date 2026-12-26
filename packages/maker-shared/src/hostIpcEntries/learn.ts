import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const optionalText = { ...text, optional: true } as const;
const number = { type: 'number' } as const;
const boolean = { type: 'boolean' } as const;
const strings = { type: 'array', items: text, optional: true } as const;
const sourceKind = { ...text, enum: ['freetext', 'hub', 'session'] } as const;
const obj = (properties: Record<string, HostIpcSchema>): HostIpcSchema => ({ type: 'object', properties });

const run = obj({
  runId: text, status: { ...text, enum: ['collecting', 'distilling', 'awaiting-review', 'applied', 'discarded', 'failed', 'cancelled', 'expired'] },
  sourceKind, dataOwnerId: optionalText, ownerUserId: optionalText, input: text, hubSlug: optionalText,
  hubCatalogScope: { ...optionalText, enum: ['market', 'team'] },
  sessionId: optionalText, originSessionId: optionalText, skillName: optionalText, proposalFiles: strings,
  proposalFingerprint: optionalText, reviewedProposalFingerprint: optionalText,
  reviewTargetFingerprint: { ...optionalText, nullable: true },
  usedSessionEvidence: boolean, error: optionalText, errorReason: optionalText,
  toolLoop: {
    ...obj({
      kind: { ...text, enum: ['consecutive', 'pingpong', 'rotation', 'contract'] },
      count: number,
      invalidArgs: {
        ...obj({
          toolName: { ...text, maxLength: 128 },
          errorCode: { ...text, enum: ['INVALID_ARGS'] },
          missing: { type: 'array', items: { ...text, maxLength: 40 }, optional: true, maxItems: 8 },
        }),
        optional: true,
      },
    }),
    optional: true,
  },
  assistantText: optionalText, redactionWarnings: strings, createdAt: number, updatedAt: number,
});
const runId = obj({ runId: { ...text, nonBlank: true, maxLength: 200 } });
const ok = obj({ ok: { ...boolean, literal: true } });
const change = obj({
  path: text, kind: { ...text, enum: ['added', 'removed', 'modified'] }, isBinary: boolean,
  oldContent: text, newContent: text, oldSize: number, newSize: number,
});
const local = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer' } as const;

export const LEARN_IPC: readonly HostIpcEntry[] = [
  {
    ...local, channel: 'learn:apply', access: 'write', awaitsAcceptedWork: true, params: [runId],
    result: obj({ name: text, absolutePath: text, replacedBackupPath: optionalText }),
  },
  { ...local, channel: 'learn:cancel', access: 'write', awaitsAcceptedWork: true, params: [runId], result: ok },
  { ...local, channel: 'learn:discard', access: 'write', awaitsAcceptedWork: true, params: [runId], result: ok },
  {
    ...local, channel: 'learn:get-proposal-diff', access: 'write', params: [runId],
    result: obj({ targetExists: boolean, targetPath: optionalText, changes: { type: 'array', items: change } }),
  },
  {
    ...local, channel: 'learn:list-runs', access: 'read', params: [],
    result: obj({ ready: boolean, runs: { type: 'array', items: run } }),
  },
  {
    ...local, channel: 'learn:start', access: 'write', awaitsAcceptedWork: true,
    params: [obj({
      input: { ...text, maxLength: 12_000 }, sourceKind,
      hubSlug: { ...optionalText, maxLength: 200 }, hubCatalogScope: { ...optionalText, enum: ['market', 'team'] },
      originSessionId: { ...optionalText, nonBlank: true, maxLength: 200 },
    })],
    result: obj({ runId: text }),
  },
];
