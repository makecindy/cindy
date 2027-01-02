import { bindPluginTaskCreation } from './plugin-task-creation.js';
import { bindPluginInvocations } from './plugin-invocations.js';
import path from 'node:path';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { getOrCreateHostDeviceId } from '../auth/device-identity.mjs';
import { createCredentialStore } from '../credentials/store.mjs';
import type { DeletionRetirement } from '../agent/wave4/runtimeOwners.js';
import type { HostPluginUsageReportingPorts } from '../plugins/pluginUsageReportingCore.js';
import { batchAccount, batchOneSources, batchThreeSources, batchTwoSources } from './wiring/services.js';
import type { TaskCopyReceiverLink } from './task-copy-receiver.js';

type AccountServices = Parameters<typeof batchAccount>[0];
type BatchOneInput = Parameters<typeof batchOneSources>[1];
type BatchTwoServices = Parameters<typeof batchTwoSources>[0];
type BatchTwoInput = Parameters<typeof batchTwoSources>[1];
type BatchThreeInput = Parameters<typeof batchThreeSources>[1];
type Store = Awaited<ReturnType<typeof createCredentialStore>>;
type AccountAuth = Parameters<typeof batchAccount>[3];
type CompanionDeviceLister = {
  listCompanionDevices: BatchTwoInput['listCompanionDevices'];
  getRemoteLinkCloseEpoch?: (deviceId: string) => number;
  captureSharedTaskTransport?: NonNullable<BatchTwoInput['captureSharedTaskTransport']>;
} & Partial<import('../agent/wave4/setupMigrationCore.js').SetupLink>
  & Partial<NonNullable<ReturnType<NonNullable<BatchOneInput['deviceLink']>>>>;

export interface Wave4WiringDeps {
  currentDeviceId(): string | null | undefined;
  resolveFallbackDeviceId?: () => string;
  keyringApplication?: () => string | undefined;
  openCredentialStore?: (input: { userDataDir: string; keyringApplication?: string }) => Promise<Store>;
  withRefreshFlight: NonNullable<AccountAuth['withRefreshFlight']>;
  publishAccessToken: NonNullable<AccountAuth['publishAccessToken']>;
  profile: NonNullable<AccountAuth['profile']>;
  deletion?: Omit<DeletionRetirement, 'store'>;
}

export interface Wave4StartupInput {
  current(): boolean;
  layout: BatchThreeInput['layout'];
  credentials: Store & BatchTwoInput['credentials'];
  modelAccess: BatchOneInput['modelAccess'];
  config: BatchOneInput['config'] & BatchTwoInput['config'];
  modelGroups: BatchOneInput['modelGroups'];
  fallback: BatchOneInput['fallback'];
  observeControl: BatchOneInput['observeControl'];
  invalidateBot: BatchOneInput['invalidateBot'];
  auxiliary: BatchTwoInput['auxiliary'];
  members: BatchTwoInput['members'];
  plugins: BatchTwoInput['plugins'] & BatchThreeInput['plugins'];
  deviceLink(): CompanionDeviceLister | null | undefined;
  market: BatchThreeInput['market'] & HostPluginUsageReportingPorts['api'];
  refresh: BatchThreeInput['refresh'];
  invalidate: BatchThreeInput['invalidate'];
  groupEntry: () => (NonNullable<ReturnType<BatchThreeInput['groupEntry']>> & { readProjectDir?(groupId: string): string | null }) | null;
  idleMaintenance: BatchThreeInput['idleMaintenance'];
  background: BatchThreeInput['background'];
  getScheduler: BatchThreeInput['getScheduler'];
  sessionCreated: BatchThreeInput['sessionCreated'];
  codexAuthInjection: BatchThreeInput['codexAuthInjection'];
}

export function createWave4Wiring(readServices: () => AccountServices & BatchTwoServices, deps: Wave4WiringDeps) {
  const openStore = deps.openCredentialStore ?? createCredentialStore;
  function account(store: Store) {
    const services = readServices();
    const fallbackDeviceId = deps.resolveFallbackDeviceId ?? (() => getOrCreateHostDeviceId(services.profileDir));
    const inputs = batchAccount(services, store, () => deps.currentDeviceId() ?? fallbackDeviceId(), {
      withRefreshFlight: deps.withRefreshFlight,
      publishAccessToken: deps.publishAccessToken,
      profile: deps.profile,
    });
    return deps.deletion ? { ...inputs, deletion: { ...deps.deletion, store } } : inputs;
  }
  async function signedOut() {
    const services = readServices();
    const store = await openStore({
      userDataDir: services.profileDir,
      keyringApplication: deps.keyringApplication?.(),
    });
    return account(store);
  }
  function startupSources(input: Wave4StartupInput) {
    const services = readServices();
    bindPluginTaskCreation(services, input);
    bindPluginInvocations(services, { plugins: input.plugins, market: input.market });
    return {
      batch: batchOneSources(services, {
        current: input.current,
        account: account(input.credentials),
        modelAccess: input.modelAccess,
        config: input.config,
        modelGroups: input.modelGroups,
        fallback: input.fallback,
        observeControl: input.observeControl,
        invalidateBot: input.invalidateBot,
        deviceLink: input.deviceLink,
        groupEntry: input.groupEntry,
      }),
      second: batchTwoSources(services, {
        current: input.current,
        credentials: input.credentials,
        config: input.config,
        auxiliary: input.auxiliary,
        members: input.members,
        appPath: path.dirname(input.layout.drizzleDir),
        plugins: input.plugins,
        captureSharedTaskTransport: () => {
          const link = input.deviceLink();
          return input.current() ? (link?.captureSharedTaskTransport?.() ?? null) : null;
        },
        setupLink() {
          const link = input.deviceLink();
          return input.current() && link?.captureRemoteAgentAccess && link.invokeRemoteWorker
            ? link as import('../agent/wave4/setupMigrationCore.js').SetupLink : null;
        },
        taskLink() {
          const link = input.deviceLink();
          return input.current() && typeof (link as Partial<TaskCopyReceiverLink> | null | undefined)?.getSelfDeviceId === 'function'
            ? link as TaskCopyReceiverLink : null;
        },
        listCompanionDevices: () => {
          const link = input.deviceLink();
          if (!input.current() || !link) throwIpcError('PRECONDITION_FAILED', 'Device link unavailable');
          return link.listCompanionDevices();
        },
      }),
      third: batchThreeSources(services, {
        current: input.current,
        layout: input.layout,
        credentials: input.credentials,
        plugins: input.plugins,
        deviceLink: input.deviceLink,
        market: input.market,
        refresh: input.refresh,
        invalidate: input.invalidate,
        groupEntry: input.groupEntry,
        idleMaintenance: input.idleMaintenance,
        background: input.background,
        getScheduler: input.getScheduler,
        sessionCreated: input.sessionCreated,
        codexAuthInjection: input.codexAuthInjection,
      }),
    };
  }
  return { account, signedOut, startupSources };
}
