import type { CustomProviderConfig } from '@cindy/model-providers';
import { dataOwnerStorageKey } from '../../../../desktop/src/main/dataOwnerPath.js';
import { validateCustomMcpConfig } from '../../../../desktop/src/main/maker-host/custom-mcp-store.js';
import { validateCustomProviderConfig } from '../../../../desktop/src/main/maker-host/custom-provider-store.js';
import { subscriptionAccountKind } from '../../../../desktop/src/main/maker-host/subscription-account-kind.js';
import { parseRuntimeKeys } from '../../../../desktop/src/main/maker-ipc/providerMutationCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { CustomMcpConfig } from '../../../../desktop/src/shared/customMcp.js';
import type { InstalledGhost } from '../../../../desktop/src/shared/ghost.js';
import { isManagedSidecarProviderId } from '../../../../desktop/src/shared/localModelRuntime.js';
import { customMcpSecretStorageKey, PROVIDER_SECRET_IDS, type ProviderSecretId } from '../../../../desktop/src/shared/providerSecrets.js';
import type { HostProviderAdmin, ProviderWriteAdmission } from '../provider-admin.js';
import type { BuiltinApiKeyWriter } from '../provider-config.js';
import type { SetupSecretPorts } from './setupSecretsCore.js';

export interface HostSetupCustomMcp {
  getBuiltinMcpServerNames(): readonly string[];
  listCustomMcpServers(): Promise<readonly { id: string }[]>;
  customMcpServerExists(id: string): Promise<boolean>;
  createCustomMcpServer(config: CustomMcpConfig, admit: () => void): Promise<unknown>;
  refreshCustomMcpProviders(): Promise<unknown>;
}

export interface HostSetupPluginSecrets {
  roster(): readonly InstalledGhost[];
  saved(instanceKey: string, key: string): boolean;
  store(instanceKey: string, key: string, value: string): boolean;
  changed(instanceKey: string, key: string): void;
}

export interface HostSetupSecretSources {
  ownerId(): string | null;
  provider(): {
    config: ProviderWriteAdmission['config'] & {
      hasBuiltinApiKey(id: ProviderSecretId): boolean;
      builtinApiKeyWriter(owner: string): BuiltinApiKeyWriter;
    };
    admin: HostProviderAdmin;
  } | null;
  listProviders(): Promise<readonly { id: string }[]>;
  providerChanged(): void;
  customMcp(): HostSetupCustomMcp | null;
  mcpChanged(): Promise<void>;
  credential(key: string, check: () => void): { write(value: string): void } | null;
  plugins(): HostSetupPluginSecrets | null;
}

const builtinIds = new Set<string>(PROVIDER_SECRET_IDS);

function unavailable(): never {
  return throwIpcError('PRECONDITION_FAILED', 'Host settings are not ready');
}

export function hostSetupSecretPorts(sources: HostSetupSecretSources, assertCurrent: () => void):
  SetupSecretPorts & { providerIds(): Promise<Iterable<string>>; mcpIds(): Promise<Iterable<string>> } {
  const owner = () => {
    assertCurrent();
    return sources.ownerId() ?? throwIpcError('OWNER_CHANGED', 'Active account changed');
  };
  const provider = () => { assertCurrent(); return sources.provider() ?? unavailable(); };
  const mcp = () => { assertCurrent(); return sources.customMcp() ?? unavailable(); };
  const plugins = () => { assertCurrent(); return sources.plugins() ?? unavailable(); };
  return {
    provider: {
      async create(config, keys, admit) {
        const validation = validateCustomProviderConfig(config);
        if (!validation.ok) throwIpcError(validation.code, validation.message);
        const runtimeKeys = parseRuntimeKeys(keys) ?? throwIpcError('INVALID_PARAMS', 'invalid provider runtime keys');
        const custom = config as unknown as CustomProviderConfig;
        if (isManagedSidecarProviderId(custom.id) || custom.auth?.native === 'claude' || custom.auth?.native === 'xai'
          || subscriptionAccountKind(custom.id) !== null) {
          throwIpcError('UNSUPPORTED_CAPABILITY', 'This connection is not changed on the Host');
        }
        const { config: providerConfig, admin } = provider();
        admit();
        const result = await admin.run({ config: providerConfig, admitWrite: admit },
          core => core.createCustomProvider(custom, runtimeKeys, {}, async () => { admit(); }));
        admit();
        return { ok: result.ok };
      },
    },
    mcp: {
      async create(config, admit) {
        const custom = mcp();
        const validation = validateCustomMcpConfig(config, custom.getBuiltinMcpServerNames());
        if (!validation.ok) throwIpcError(validation.code, validation.message);
        if (await custom.customMcpServerExists(config.id)) {
          throwIpcError('ALREADY_EXISTS', `custom mcp '${config.id}' already exists`);
        }
        admit();
        await custom.createCustomMcpServer(config, admit);
        admit();
      },
      storeToken(id, token, admit) {
        const key = `owner_${dataOwnerStorageKey(owner())}_${customMcpSecretStorageKey(id)}`;
        const writer = sources.credential(key, admit) ?? unavailable();
        admit();
        writer.write(token);
      },
      async refresh() {
        const custom = mcp();
        await custom.refreshCustomMcpProviders();
        assertCurrent();
        await sources.mcpChanged();
      },
    },
    builtin: {
      has(id) {
        return builtinIds.has(id) && provider().config.hasBuiltinApiKey(id);
      },
      store(id, value, admit) {
        if (!builtinIds.has(id)) throwIpcError('INVALID_PARAMS', 'Unsupported builtin provider');
        const writer = provider().config.builtinApiKeyWriter(owner());
        const commit = () => { admit(); writer.assertCurrent(); };
        commit();
        writer.store(id, value, commit);
        writer.assertCurrent();
        sources.providerChanged();
      },
    },
    plugins: {
      roster: () => plugins().roster(),
      saved: (instanceKey, key) => plugins().saved(instanceKey, key),
      store(instanceKey, key, value, admit) {
        const store = plugins();
        admit();
        return store.store(instanceKey, key, value);
      },
      changed: (instanceKey, key) => plugins().changed(instanceKey, key),
    },
    async providerIds() {
      assertCurrent();
      const rows = await sources.listProviders();
      assertCurrent();
      return rows.map(row => row.id);
    },
    async mcpIds() {
      const rows = await mcp().listCustomMcpServers();
      assertCurrent();
      return rows.map(row => row.id);
    },
  };
}
