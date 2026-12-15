import path from 'node:path';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { getOrCreateHostDeviceId } from '../auth/device-identity.mjs';
import { createCredentialStore } from '../credentials/store.mjs';
import type { DeletionRetirement } from '../agent/wave4/runtimeOwners.js';
import { batchAccount, batchOneSources, batchTwoSources } from './wiring/services.js';

type AccountServices = Parameters<typeof batchAccount>[0];
type BatchOneInput = Parameters<typeof batchOneSources>[1];
type BatchTwoServices = Parameters<typeof batchTwoSources>[0];
type BatchTwoInput = Parameters<typeof batchTwoSources>[1];
type Store = Awaited<ReturnType<typeof createCredentialStore>>;
type AccountAuth = Parameters<typeof batchAccount>[3];
type CompanionDeviceLister = { listCompanionDevices: BatchTwoInput['listCompanionDevices'] };

export interface Wave4WiringDeps {
  currentDeviceId(): string | null | undefined;
  keyringApplication?: () => string | undefined;
  openCredentialStore?: (input: { userDataDir: string; keyringApplication?: string }) => Promise<Store>;
  withRefreshFlight: NonNullable<AccountAuth['withRefreshFlight']>;
  publishAccessToken: NonNullable<AccountAuth['publishAccessToken']>;
  profile: NonNullable<AccountAuth['profile']>;
  deletion?: Omit<DeletionRetirement, 'store'>;
}

export interface Wave4StartupInput {
  current(): boolean;
  credentials: Store & BatchTwoInput['credentials'];
  modelAccess: BatchOneInput['modelAccess'];
  config: BatchOneInput['config'] & BatchTwoInput['config'];
  modelGroups: BatchOneInput['modelGroups'];
  fallback: BatchOneInput['fallback'];
  observeControl: BatchOneInput['observeControl'];
  invalidateBot: BatchOneInput['invalidateBot'];
  auxiliary: BatchTwoInput['auxiliary'];
  members: BatchTwoInput['members'];
  drizzleDir: string;
  plugins: BatchTwoInput['plugins'];
  deviceLink(): CompanionDeviceLister | null | undefined;
}

export function createWave4Wiring(readServices: () => AccountServices & BatchTwoServices, deps: Wave4WiringDeps) {
  const openStore = deps.openCredentialStore ?? createCredentialStore;
  function account(store: Store) {
    const services = readServices();
    const inputs = batchAccount(services, store, () => deps.currentDeviceId() ?? getOrCreateHostDeviceId(services.profileDir), {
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
      }),
      second: batchTwoSources(services, {
        current: input.current,
        credentials: input.credentials,
        config: input.config,
        auxiliary: input.auxiliary,
        members: input.members,
        appPath: path.dirname(input.drizzleDir),
        plugins: input.plugins,
        listCompanionDevices: () => {
          const link = input.deviceLink();
          if (!input.current() || !link) throwIpcError('PRECONDITION_FAILED', 'Device link unavailable');
          return link.listCompanionDevices();
        },
      }),
    };
  }
  return { account, signedOut, startupSources };
}
