import {
  CLOUD_MODEL_GROUPS_CHANNEL,
  CLOUD_MODEL_GROUPS_MAX_BYTES,
  CLOUD_MODEL_GROUPS_OPS,
  cloudModelGroupsRequestSchema,
  type CloudModelGroupsState,
} from '../../shared/cloudModelGroups.js';
import type { SettingsOwnerStamp } from '../../shared/hostSettings.js';
import type { ModelGroupsConfig } from '../../shared/modelGroups.js';
import { runReportedRemoteChange } from './maintenance.js';

export interface ModelGroupsSettingsSnapshot {
  revision: string;
  config: ModelGroupsConfig;
}

export interface ModelGroupsChannelDeps {
  isInstanceOwner(): boolean;
  owner(): SettingsOwnerStamp | null;
  read(): Promise<ModelGroupsSettingsSnapshot | null>;
  save(
    update: Record<string, unknown>,
    options: { expectedRevision: string; assertCurrent(): void },
  ): Promise<ModelGroupsSettingsSnapshot>;
  changed?(): void;
}

const UPDATE_MAX_BYTES = CLOUD_MODEL_GROUPS_MAX_BYTES - 128 * 1024;

const fail = (code: string, message: string): never => {
  throw new Error(`[${code}] ${message}`);
};

const conflict = (error: unknown) => {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'CONFLICT') return true;
  return error instanceof Error && /^\[(?:REVISION_CONFLICT|CONFLICT)\]/.test(error.message);
};

export function createModelGroupsChannel(deps: ModelGroupsChannelDeps) {
  const supportedOps = [...CLOUD_MODEL_GROUPS_OPS];
  const ownerAtIngress = (): SettingsOwnerStamp => {
    if (!deps.isInstanceOwner()) fail('PERMISSION_DENIED', 'not the instance owner');
    return deps.owner() ?? fail('OWNER_CHANGED', 'the instance account is changing');
  };
  const assertOwner = (owner: SettingsOwnerStamp) => {
    const now = deps.isInstanceOwner() ? deps.owner() : null;
    if (!now || now.dataOwnerId !== owner.dataOwnerId || now.ownerGeneration !== owner.ownerGeneration)
      fail('OWNER_CHANGED', 'the instance account changed');
  };
  const project = (owner: SettingsOwnerStamp, snapshot: ModelGroupsSettingsSnapshot | null): CloudModelGroupsState => {
    if (!snapshot) return { status: 'unreadable', ownerGeneration: owner.ownerGeneration, supportedOps };
    const state: CloudModelGroupsState = {
      status: 'ready',
      ownerGeneration: owner.ownerGeneration,
      revision: snapshot.revision,
      config: snapshot.config,
      supportedOps,
    };
    if (Buffer.byteLength(JSON.stringify(state), 'utf8') > CLOUD_MODEL_GROUPS_MAX_BYTES)
      fail('SETTINGS_RESPONSE_TOO_LARGE', 'smart routing is too large to manage remotely');
    return state;
  };
  return {
    channel: CLOUD_MODEL_GROUPS_CHANNEL,
    async handle(_controller: string, raw: unknown): Promise<CloudModelGroupsState> {
      const owner = ownerAtIngress();
      const parsed = cloudModelGroupsRequestSchema.safeParse(raw);
      if (!parsed.success) fail('INVALID_PARAMS', 'invalid smart routing request');
      const request = parsed.data!;
      if (request.op === 'read') {
        const snapshot = await deps.read();
        assertOwner(owner);
        return project(owner, snapshot);
      }
      if (Buffer.byteLength(JSON.stringify(request.update), 'utf8') > UPDATE_MAX_BYTES)
        fail('INVALID_PARAMS', 'smart routing change is too large');
      return runReportedRemoteChange(async () => {
        if (request.ownerGeneration !== owner.ownerGeneration) fail('OWNER_CHANGED', 'the instance account changed');
        let saved: ModelGroupsSettingsSnapshot;
        try {
          saved = await deps.save(request.update, {
            expectedRevision: request.revision,
            assertCurrent: () => assertOwner(owner),
          });
        } catch (error) {
          if (conflict(error)) fail('REVISION_CONFLICT', 'smart routing changed; reload before saving');
          if (error instanceof Error && /^\[[A-Z_]+\]/.test(error.message)) throw error;
          fail('PRECONDITION_FAILED', 'smart routing was not saved');
        }
        assertOwner(owner);
        deps.changed?.();
        return project(owner, saved!);
      });
    },
  };
}
