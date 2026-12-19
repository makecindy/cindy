import {
  CLOUD_PERSONALIZATION_CHANNEL,
  cloudPersonalizationRequestSchema,
  type CloudPersonalizationState,
} from '../../shared/cloudPersonalization.js';
import type { HostSettingState, PersonalizationSettings, SettingsOwnerStamp } from '../../shared/hostSettings.js';
import type { OverrideSettingsCommitOptions, OverrideSettingsMutation } from '../maker-host/override-settings-file.js';
import { runReportedRemoteChange } from './maintenance.js';
import type { RemotePersonalizationAuthority } from '../host-settings/personalization.js';

export interface PersonalizationChannelDeps {
  isInstanceOwner(): boolean;
  owner(): SettingsOwnerStamp | null;
  inspect(): Promise<HostSettingState<PersonalizationSettings>>;
  commit(mutation: OverrideSettingsMutation<PersonalizationSettings>, options: OverrideSettingsCommitOptions, authority?: RemotePersonalizationAuthority): Promise<unknown>;
  deviceAccessEpoch?(): string;
}

const fail = (code: string, message: string): never => {
  throw new Error(`[${code}] ${message}`);
};

export function createPersonalizationChannel(deps: PersonalizationChannelDeps) {
  const ownerAtIngress = (): SettingsOwnerStamp => {
    if (!deps.isInstanceOwner()) fail('PERMISSION_DENIED', 'not the instance owner');
    return deps.owner() ?? fail('OWNER_CHANGED', 'the instance account is changing');
  };
  const state = async (owner: SettingsOwnerStamp): Promise<CloudPersonalizationState> => {
    const current = await deps.inspect();
    return current.status === 'ready'
      ? {
          status: 'ready',
          ownerGeneration: owner.ownerGeneration,
          revision: current.revision,
          userPrompt: current.value.userPrompt,
          customized: current.isCustomized,
        }
      : { status: current.status === 'unreadable' ? 'unreadable' : 'unavailable', ownerGeneration: owner.ownerGeneration };
  };
  return {
    channel: CLOUD_PERSONALIZATION_CHANNEL,
    async handle(controller: string, raw: unknown, assertAccessCurrent?: () => void): Promise<CloudPersonalizationState> {
      const checkAccess = assertAccessCurrent ?? (() => fail('ACCESS_REVOKED', 'remote control authorization is unavailable'));
      checkAccess();
      const owner = ownerAtIngress();
      const parsed = cloudPersonalizationRequestSchema.safeParse(raw);
      if (!parsed.success) fail('INVALID_PARAMS', 'invalid personalization request');
      const request = parsed.data!;
      if (request.op === 'read') {
        const result = await state(owner);
        checkAccess();
        const now = deps.isInstanceOwner() ? deps.owner() : null;
        if (!now || now.dataOwnerId !== owner.dataOwnerId || now.ownerGeneration !== owner.ownerGeneration)
          fail('OWNER_CHANGED', 'the instance account changed');
        return result;
      }
      const ingressEpoch = (assertAccessCurrent as (() => void) & { deviceAccessEpoch?: string }).deviceAccessEpoch;
      if (deps.deviceAccessEpoch && !ingressEpoch) fail('ACCESS_REVOKED', 'remote control authorization is unavailable');
      const authority = ingressEpoch ? { controller, epoch: ingressEpoch } : undefined;
      if (authority && !controller) fail('ACCESS_REVOKED', 'remote control identity is unavailable');
      checkAccess();
      return runReportedRemoteChange(async () => {
        if (request.ownerGeneration !== owner.ownerGeneration) fail('OWNER_CHANGED', 'the instance account changed');
        const assertCurrent = () => {
          checkAccess();
          const now = deps.isInstanceOwner() ? deps.owner() : null;
          if (!now || now.dataOwnerId !== owner.dataOwnerId || now.ownerGeneration !== owner.ownerGeneration)
            fail('OWNER_CHANGED', 'the instance account changed');
        };
        try {
          await deps.commit(
            request.op === 'save' ? { set: { userPrompt: request.userPrompt } } : { clear: ['userPrompt'] },
            { expectedRevision: request.revision, assertCurrent },
            authority,
          );
        } catch (error) {
          const code = (error as { code?: unknown })?.code;
          if (code === 'CONFLICT') fail('REVISION_CONFLICT', 'the instructions changed; reload before saving');
          if (error instanceof Error && /^\[[A-Z_]+\]/.test(error.message)) throw error;
          fail('PRECONDITION_FAILED', 'the instructions were not saved');
        }
        assertCurrent();
        const result = await state(owner);
        assertCurrent();
        return result;
      });
    },
  };
}
