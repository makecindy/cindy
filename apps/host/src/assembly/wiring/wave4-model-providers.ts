import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { isDeviceLinkInvoke } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { PROVIDER_SHARE_IPC } from '../../../../desktop/src/shared/providerShare.js';
import { createProviderDiscoveryImport } from '../../agent/m7/providerDiscoveryImport.js';
import { createProviderDraftMemory, type ProviderAuthority } from '../../agent/m7/providerDraftMemory.js';
import { createProviderFetchSources } from '../../agent/m7/providerFetchSources.js';
import { bindProviderShareOwner } from '../../agent/m7/providerShareOwner.js';
import { createQuotaGrantCore } from '../../agent/wave4/providerQuotaGrantCore.js';
import { assertHostTaskOwner } from '../../agent/provisional-session-commit.js';
import { getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import type { ProfileModelsServices } from './profile-models.js';
import type { SharedWiringServices } from './services.js';

export type Wave4ModelProvidersServices = Pick<SharedWiringServices,
  'account' | 'admission' | 'captureWave4' | 'eventHub' | 'sessionControlAdmission' | 'taskWriteAdmission' | 'hostWriteRefusal'
> & Pick<ProfileModelsServices, 'providerConfig'>;

function retired(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider document is no longer current');
}

function bindDocument(ports: Wave4ModelProvidersServices, life: AbortSignal, caller: HostIpcHandlerContext) {
  const profile = ports.admission;
  const session = ports.sessionControlAdmission?.current();
  const config = ports.providerConfig;
  const realm = ports.account.realm;
  const owner = caller.owner;
  const authority = ports.taskWriteAdmission;
  if (!profile || !session || !config || !owner.dataOwnerId || session.profile !== profile.profile) return retired();
  const current = () => {
    life.throwIfAborted();
    assertHostTaskOwner(authority, owner);
    if (ports.admission !== profile || ports.sessionControlAdmission?.current() !== session ||
        ports.account.realm !== realm || ports.providerConfig !== config) retired();
  };
  const delivery = (profile as typeof profile & { assertDeliveryCurrent?(): void }).assertDeliveryCurrent;
  const lease = {
    profile: profile.profile,
    release: profile.release,
    assertCurrent() {
      current();
      session.assertCurrent();
      authority.assertWritable();
    },
    assertDeliveryCurrent() {
      current();
      (delivery ?? profile.assertCurrent).call(profile);
    },
  };
  const scoped: ProviderAuthority = {
    authority, admission: () => lease,
    captureDocument(request) {
      if (getHostDocumentLifetime(request) !== life) retired();
      return { identity: life, assertCurrent: current };
    },
  };
  const publish = (channel: string, payload: unknown) => {
    lease.assertDeliveryCurrent();
    ports.eventHub.publish({ type: 'plugin_push', channel, payload, ownerStamp: owner });
  };
  const memory = createProviderDraftMemory({ ...scoped, publish });
  const imports = createProviderDiscoveryImport({ ...scoped, config,
    pick: async () => throwIpcError('UNSUPPORTED_CAPABILITY', 'A native import picker is required') });
  life.addEventListener('abort', imports.close, { once: true });
  const diagnostics = createProviderFetchSources({ authority, admission: () => lease, document: scoped.captureDocument,
    readHeaders: config.readHeaders, readKey: config.readKey, oauthStorage: config.recipeSecretIo });
  const notes = bindProviderShareOwner(() => ({
    sessionControl: { profile: lease.profile, current: () => lease },
    holdGeneration: () => authority.profileHoldGeneration(), readOwner: () => authority.readOwnerStamp(),
    authRealm: () => ports.account.realm ?? '', notesChanged: stamp => publish(PROVIDER_SHARE_IPC.NOTES_CHANGED, stamp),
  }));
  return { lease, memory, imports, diagnostics, quota: createQuotaGrantCore(ports, life, lease), setNote: notes['provider-share:set-received-note'] };
}

export function wireWave4ModelProviders(ports: Wave4ModelProvidersServices) {
  const documents = new WeakMap<AbortSignal, ReturnType<typeof bindDocument>>();
  return {
    modelProviderCommand(caller: HostIpcHandlerContext, name: 'model-access:rotate' | 'model-groups:apply-switch-offer' |
      'maker:provider:models-auto-refresh' | 'maker:provider:models-refresh' | 'maker:provider:models-rediscover', args: readonly unknown[]) {
      const source = ports.captureWave4(caller);
      if (!source || !caller.registerReplyCheck) return retired();
      caller.registerReplyCheck(() => {
        try { source.scope.assertCurrent(); return true; } catch { return false; }
      });
      if (name === 'model-access:rotate') return source.rotate();
      const run = source.operation('models', name);
      if (!run) throwIpcError('UNSUPPORTED_CAPABILITY', 'Model execution unavailable');
      return run(args);
    },
    providerDocument(caller: HostIpcHandlerContext) {
      if (caller.caller !== 'local' || isDeviceLinkInvoke() || !caller.callerDocument || !caller.registerReplyCheck ||
          !caller.assertCallerAuthorized) throwIpcError('PERMISSION_DENIED', 'Native provider document required');
      caller.signal.throwIfAborted();
      caller.assertCallerAuthorized();
      const life = getHostDocumentLifetime(caller);
      const source = documents.get(life) ?? bindDocument(ports, life, caller);
      source.lease.assertCurrent();
      documents.set(life, source);
      return source;
    },
  };
}
