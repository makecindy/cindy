import type { HostIpcSchema } from './hostIpcRegistry.js';

export const MAX_ORCA_TEAM_FAVORITES = 50;
export const MAX_ORCA_TEAM_FAVORITE_MEMBERS = 20;
export const MAX_ORCA_TEAM_FAVORITE_NAME_LENGTH = 120;

export const ORCA_SAVED_TEAMS_FAILURES = [
  'owner-changed', 'limit', 'not-found', 'invalid-input', 'storage-unavailable', 'unsupported-version',
  'conflict', 'legacy-read-denied', 'legacy-invalid', 'import-not-allowed',
] as const;

const text = { type: 'string' } as const;
const optionalText = { ...text, nonBlank: true, optional: true } as const;
const name = { ...text, nonBlank: true, maxLength: MAX_ORCA_TEAM_FAVORITE_NAME_LENGTH } as const;
const id = { ...text, nonBlank: true } as const;
const integer = { type: 'number', integer: true } as const;
const enabled = { type: 'boolean', optional: true, literal: true } as const;
const object = (properties: Record<string, HostIpcSchema>): HostIpcSchema => ({ type: 'object', properties });
const kind = (value: string): HostIpcSchema => ({ ...text, enum: [value] });

const member = object({
  role: id, botId: optionalText, agent: { ...text, enum: ['claude-code', 'codex', 'pi', 'acp'] },
  model: text, modelGroup: optionalText, effort: { ...text, optional: true },
  fast: { type: 'oneOf', optional: true, variants: [{ type: 'boolean' }, kind('ultrafast')] },
  providerId: { ...id, nullable: true },
  workerPermissionMode: { ...text, enum: ['auto', 'bypassPermissions'], optional: true },
  followsWorkerPermissionDefault: enabled, executionDeviceId: optionalText,
  agentDeviceId: { ...optionalText, nullable: true }, workingDir: optionalText, projectPath: optionalText,
  worktree: { ...object({ sourceBranch: id }), optional: true }, workerDialogue: enabled,
});
const members = { type: 'array', items: member, maxItems: MAX_ORCA_TEAM_FAVORITE_MEMBERS } as const;
const favorite = { id, name, createdAt: integer, members };
export const ORCA_SAVED_TEAMS_SNAPSHOT_SCHEMA = object({
  revision: integer,
  favorites: { type: 'array', maxItems: MAX_ORCA_TEAM_FAVORITES, items: object({ ...favorite, revision: integer }) },
  legacyImport: { ...object({ importedCount: integer }), nullable: true },
});
const failure = object({ ok: { type: 'boolean', literal: false }, reason: { ...text, enum: ORCA_SAVED_TEAMS_FAILURES } });
const success = { ok: { type: 'boolean', literal: true } as const, snapshot: ORCA_SAVED_TEAMS_SNAPSHOT_SCHEMA };

export const ORCA_SAVED_TEAMS_OWNER_SCHEMA = object({ scope: { ...text, maxLength: 20 }, generation: integer });
export const ORCA_SAVED_TEAMS_READ_SCHEMA: HostIpcSchema = {
  type: 'oneOf', variants: [object({ ...success, canImport: { type: 'boolean' } }), failure],
};
export const ORCA_SAVED_TEAMS_APPLY_SCHEMA: HostIpcSchema = {
  type: 'oneOf', variants: [object({ ...success, valueId: optionalText }), failure],
};
const expected = { id, expectedRevision: integer };
export const ORCA_SAVED_TEAMS_MUTATION_SCHEMA: HostIpcSchema = {
  type: 'oneOf', variants: [
    object({ kind: kind('add'), name, members }),
    object({ kind: kind('rename'), ...expected, name }),
    object({ kind: kind('overwrite'), ...expected, members }),
    object({ kind: kind('delete'), ...expected }),
    object({ kind: kind('import'), source: { type: 'oneOf', variants: [
      object({ kind: kind('missing') }),
      object({ kind: kind('present'), raw: { ...text, maxLength: 8 * 1024 * 1024 } }),
    ] } }),
  ],
};

export const ORCA_LEGACY_SAVED_TEAMS_SCHEMA = object({
  version: integer, favorites: { type: 'array', maxItems: MAX_ORCA_TEAM_FAVORITES, items: object(favorite) },
});
