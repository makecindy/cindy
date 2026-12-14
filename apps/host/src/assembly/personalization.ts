import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { createPersonalizationService, type PersonalizationOwner } from '../../../desktop/src/main/host-settings/personalization-service.js';
import { OverrideSettingsError } from '../../../desktop/src/main/maker-host/override-settings-file.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { captureHostTaskWriteAdmission } from '../agent/provisional-session-commit.js';
import { HostIpcOwnerScopeChangedError } from '../typed-error.mjs';
import type { HostIpcBinding, HostIpcHandlerContext } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';
import { readDeviceAccessEpoch, readDeviceAccessProof, withDeviceAccessFence } from '../../../desktop/src/main/device-link/deviceAccessFence.js';
import { createDeviceLinkSettingsStore } from '../../../desktop/src/main/device-link/settings-store.js';
import { assertWebGrantLive, withWebPersonalizationFence } from '../../../desktop/src/main/host-settings/web-personalization-fence.js';
import { notifyUserPromptMutation } from '../../../desktop/src/main/maker-host/user-prompt-runtime-invalidation.js';

const GET = 'personalization:get';
const MIGRATE = 'personalization:migrate';
const SAVE = 'personalization:save';
const PROFILE_PROOF = 'personalization:profile-proof';
const DEVICE_SAVE = 'personalization:device-save';
const WEB_SAVE = 'personalization:web-save';
const CHANGED = 'personalization:changed';
const wireFields = { initialized: 'required', userPrompt: 'required', revision: 'required', acceptsLegacy: 'required' } as const;

export const personalizationAssembly = {
  family: 'personalization',
  resultFields: { [GET]: { result: wireFields }, [MIGRATE]: { result: wireFields }, [SAVE]: { result: wireFields },
    [PROFILE_PROOF]: { result: { proof: 'required' } }, [DEVICE_SAVE]: { result: wireFields }, [WEB_SAVE]: { result: wireFields } },
  nativeOwnerPushChannels: [CHANGED],
  replyChannels: [GET, MIGRATE, SAVE, PROFILE_PROOF, DEVICE_SAVE, WEB_SAVE],
  replyScope: () => captureReplyIdentity(),
  bind: ctx => {
    const deviceSettings = createDeviceLinkSettingsStore({ getUserDataDir: () => ctx.profileDir,
      withAvailabilityPolicyMutation: async (_provider, work) => work(), preserveUnreadable: true });
    const service = createPersonalizationService({
      userDataDir: () => ctx.profileDir,
      assertOwner: owner => {
        if (ctx.localDbAdmission.isOwnerBoundaryPending() || !matchesHostIpcOwnerStamp(owner, ctx.localDbAdmission.readOwnerStamp()))
          throw new HostIpcOwnerScopeChangedError();
      },
      changed: (owner, revision) => {
        ctx.publish({ type: 'plugin_push', channel: CHANGED, payload: null, ownerStamp: owner });
        const maker = ctx.userPromptMaker();
        if (!maker || ctx.localDbAdmission.isOwnerBoundaryPending()) return;
        if (!matchesHostIpcOwnerStamp(owner, ctx.localDbAdmission.readOwnerStamp())) return;
        void notifyUserPromptMutation(maker, () => {
          if (ctx.localDbAdmission.isOwnerBoundaryPending() || !matchesHostIpcOwnerStamp(owner, ctx.localDbAdmission.readOwnerStamp()))
            throw new HostIpcOwnerScopeChangedError();
        }, revision).catch(() => {});
      },
    });
    function capture(input: unknown, call: HostIpcHandlerContext, write: boolean) {
      if (!input || typeof input !== 'object' || !matchesHostIpcOwnerStamp(input as PersonalizationOwner, call.owner))
        throw new HostIpcOwnerScopeChangedError();
      const owner = call.owner as PersonalizationOwner;
      const admission = write ? captureHostTaskWriteAdmission(ctx.localDbAdmission, call) : undefined;
      const check = () => { call.signal.throwIfAborted(); call.assertCallerAuthorized?.(); admission?.(); };
      check();
      return { owner, check };
    }
    function wire(state: ReturnType<typeof service.inspect>) {
      if (state.status !== 'ready') throw new Error('PERSONALIZATION_UNREADABLE');
      return { initialized: state.value.initialized, userPrompt: state.value.userPrompt, revision: state.revision,
        acceptsLegacy: state.value.migrationState === 'provisional' };
    }
    const bindings: Record<string, HostIpcBinding> = {
      [GET]: ([raw], call) => { const { owner, check } = capture(raw, call, false); return wire(service.inspect(owner, check)); },
      [MIGRATE]: async ([raw, legacy], call) => { const { owner, check } = capture(raw, call, true); return wire(await service.migrate(owner, legacy as string | null, check)); },
      [SAVE]: async ([raw, value, revision], call) => {
        const { owner, check } = capture(raw, call, true);
        try { return wire(await service.save(owner, value as string, revision as string, check)); }
        catch (error) {
          if (error instanceof OverrideSettingsError && error.code === 'CONFLICT') throwIpcError('PRECONDITION_FAILED', 'Personalization changed; reload and retry');
          throw error;
        }
      },
      [PROFILE_PROOF]: ([raw, nonce], call) => {
        const { check } = capture(raw, call, false);
        const proof = readDeviceAccessProof(ctx.profileDir, nonce as string);
        check();
        return { proof };
      },
      [DEVICE_SAVE]: async ([raw, value, revision, controller, epoch, nonce], call) => {
        const { owner, check } = capture(raw, call, true);
        return withDeviceAccessFence(ctx.profileDir, async () => {
          const authorized = () => {
            check();
            readDeviceAccessProof(ctx.profileDir, nonce as string);
            const access = deviceSettings.inspectDeviceLinkSettings();
            if (readDeviceAccessEpoch(ctx.profileDir) !== epoch || access.status !== 'ready' || !access.value.remoteControlEnabled
              || access.value.revokedControllers.includes(controller as string)) throwIpcError('DEVICE_LINK_ACCESS_REVOKED', 'remote control authorization changed');
          };
          authorized();
          try { return wire(await service.save(owner, value as string, revision as string, authorized)); }
          catch (error) {
            if (error instanceof OverrideSettingsError && error.code === 'CONFLICT') throwIpcError('PRECONDITION_FAILED', 'Personalization changed; reload and retry');
            throw error;
          }
        });
      },
      [WEB_SAVE]: async ([raw, value, revision, expiresAt, nonce], call) => {
        const { owner, check } = capture(raw, call, true);
        return withDeviceAccessFence(ctx.profileDir, async () => {
          const authorized = () => {
            check();
            readDeviceAccessProof(ctx.profileDir, nonce as string);
            const remaining = (expiresAt as number) - Date.now();
            if (remaining <= 0 || remaining > 35_000) throwIpcError('PERMISSION_DENIED', 'settings request expired');
          };
          authorized();
          try { return wire(await service.save(owner, value as string, revision as string, authorized,
            publish => withWebPersonalizationFence(ctx.profileDir, () => {
              assertWebGrantLive(ctx.profileDir, nonce as string);
              return publish();
            }))); }
          catch (error) {
            if (error instanceof OverrideSettingsError && error.code === 'CONFLICT') throwIpcError('PRECONDITION_FAILED', 'Personalization changed; reload and retry');
            throw error;
          }
        });
      },
    };
    return bindings;
  },
} satisfies HostFamilyAssembly;
