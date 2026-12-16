import { isDeviceLinkInvoke } from '../../../../desktop/src/main/device-link/invoke-context.js';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { captureProviderDocument, createProviderDraftMemory, type ProviderAuthority } from '../m7/providerDraftMemory.js';
import { createProviderDiscoveryImport } from '../m7/providerDiscoveryImport.js';
import { createProviderFetchSources } from '../m7/providerFetchSources.js';
import { createProviderAccountFlows, type ProviderCaller } from '../m7/providerAccountFlows.js';
import { bindProviderShareOwner, type ProviderShareOwnerSources } from '../m7/providerShareOwner.js';
import { createProviderShareManagementSource, type ProviderShareManagementSources } from '../presweep/providerShareManagement.js';
import type { createHostProviderConfig } from '../provider-config.js';

import { createOwnerRefreshBridge, type OwnerRefreshPorts } from './modelProvidersRefresh.js';

type AccountPorts = Parameters<typeof createProviderAccountFlows>[0];
type Config = Pick<ReturnType<typeof createHostProviderConfig>, 'list' | 'publicViewsReadOnly' | 'mutationSecrets' | 'readKey' | 'readHeaders' | 'builtinApiKeyWriter'>;
type Caller = HostIpcHandlerContext;
type AccountHandlers = ReturnType<typeof createProviderAccountFlows>['handlers'];
type Login = Parameters<AccountHandlers['maker:provider:oauth:login']>[2];
type Cancel = Parameters<AccountHandlers['maker:provider:oauth:cancel']>[2];
type Vendor = 'claude' | 'xai';

interface ModelProvidersPorts extends ProviderAuthority {
  config: Config;
  pick: Parameters<typeof createProviderDiscoveryImport>[0]['pick'];
  publish(document: object, ...args: Parameters<Parameters<typeof createProviderDraftMemory>[0]['publish']>): void;
  oauthStorage: Parameters<typeof createProviderFetchSources>[0]['oauthStorage'];
  outbound?: Parameters<typeof createProviderFetchSources>[0]['outbound'];
  window(caller: Caller): ProviderCaller['original'] | null;
  accounts: AccountPorts;
  refresh: OwnerRefreshPorts;
  shares: Omit<ProviderShareOwnerSources & ProviderShareManagementSources, 'sessionControl' | 'readOwner' | 'holdGeneration'>;
}

export function createHostModelProvidersBridge(ports: ModelProvidersPorts) {
  const owner = Object.freeze({ ...ports.authority.readOwnerStamp() });
  const lease = ports.admission();
  if (!owner.dataOwnerId || !lease) throw new Error('Provider owner admission required');
  lease.assertCurrent();
  const realm = ports.shares.authRealm();
  const profile = lease.profile;
  const models = createOwnerRefreshBridge({ admission: lease, localDbAdmission: ports.authority },
    owner.dataOwnerId, ports.refresh, ports.config.builtinApiKeyWriter(owner.dataOwnerId));
  const lifetime = new AbortController();
  const current = () => !lifetime.signal.aborted && ports.admission() === lease && ports.shares.authRealm() === realm &&
    !ports.authority.isOwnerBoundaryPending() && matchesHostIpcOwnerStamp(owner, ports.authority.readOwnerStamp());
  const scoped: ProviderAuthority = {
    authority: ports.authority, captureDocument: caller => ports.captureDocument(caller),
    admission: () => current() ? lease : null,
  };
  const deliveryLease = {
    profile: lease.profile, release: lease.release, assertCurrent: () => lease.assertCurrent(),
    assertDeliveryCurrent: () => (lease.assertDeliveryCurrent ?? lease.assertCurrent).call(lease),
  };
  const imports = createProviderDiscoveryImport({ ...scoped, config: ports.config, pick: ports.pick });
  const diagnostics = createProviderFetchSources({ authority: scoped.authority, document: scoped.captureDocument,
    admission: () => current() ? deliveryLease : null, readKey: ports.config.readKey, readHeaders: ports.config.readHeaders,
    oauthStorage: ports.oauthStorage, outbound: ports.outbound });
  const accounts = createProviderAccountFlows(ports.accounts);
  const shareSources = { ...ports.shares, readOwner: () => current() ? owner : null,
    holdGeneration: () => ports.authority.profileHoldGeneration(), sessionControl: { profile: lease.profile, current: scoped.admission } };
  const shares = { ...bindProviderShareOwner(() => shareSources), ...createProviderShareManagementSource(shareSources) };

  function forDocument(request: Caller) {
    if (isDeviceLinkInvoke() || !request.registerReplyCheck) throw new Error('Authenticated local provider document required');
    const caller = { ...request, owner: Object.freeze({ ...request.owner }), signal: AbortSignal.any([request.signal, lifetime.signal]) };
    const document = captureProviderDocument(scoped, caller);
    const bound = { ...caller, assertCallerAuthorized: document.reply };
    const memory = createProviderDraftMemory({ ...scoped, publish: (...args) => {
      document.reply();
      ports.publish(document.identity, ...args);
    } });
    const admitted = () => { document.admit(); return bound; };
    function accountCaller(): ProviderCaller {
      document.admit();
      const original = ports.window(bound);
      if (!original || original.document !== document.identity || original.profile !== profile ||
          original.owner !== owner.dataOwnerId || original.ownerGeneration !== owner.ownerGeneration ||
          ports.accounts.current(original.senderId)?.lease !== lease || !caller.registerReplyCheck) {
        throw new Error('Original provider account window required');
      }
      return { original: Object.freeze({ ...original }), signal: caller.signal,
        assertCallerAuthorized: document.reply, registerReplyCheck: caller.registerReplyCheck };
    }
    function accountAction(id: string, input?: Login) {
      if (input && (typeof input.loginKey !== 'string' || !input.loginKey || input.loginKey.length > 256 ||
          (input.method !== undefined && input.method !== 'device' && input.method !== 'browser'))) throw new Error('Invalid login');
      const account = accountCaller();
      accounts.capture(account);
      return { ...account, signal: models.claim(id, account.signal) };
    }
    return {
      syncMemory: (snapshot: unknown) => memory(admitted(), snapshot),
      scan: () => imports.scan(admitted()), file: () => imports.file(admitted()),
      edit: (id: string, input: unknown) => imports.edit(admitted(), id, input),
      preview: (id: string, target?: unknown) => imports.preview(admitted(), id, target),
      cancelImport: (id: string) => imports.cancel(admitted(), id),
      detect: (input: Parameters<typeof diagnostics.detect>[1]) => diagnostics.detect(admitted(), input),
      modelsFetch: (input: Parameters<typeof diagnostics.modelsFetch>[1]) => diagnostics.modelsFetch(admitted(), input),
      testConnection: (input: Parameters<typeof diagnostics.testConnection>[1]) => diagnostics.testConnection(admitted(), input),
      usage: (input: Parameters<typeof accounts.handlers['maker:provider:account-usage']>[1]) =>
        accounts.handlers['maker:provider:account-usage'](accountCaller(), input),
      quotaConnection: (provider: 'bailian' | 'qianfan', input: Parameters<AccountHandlers['maker:provider:bailian-quota-connection']>[1]) =>
        accounts.handlers[`maker:provider:${provider}-quota-connection`](accountCaller(), input),
      vault: (action: 'store' | 'remove', receipt: string) => accounts.handlers[`safe-storage-${action}`](accountCaller(), receipt),
      login: (id: string, input: Login) => accounts.handlers['maker:provider:oauth:login'](accountAction(id, input), id, input),
      logout: (id: string) => accounts.handlers['maker:provider:oauth:logout'](accountAction(id), id),
      cancelLogin: (id: string, input: Cancel) => accounts.handlers['maker:provider:oauth:cancel'](accountCaller(), id, input),
      vendorLogin: (vendor: Vendor, input: Login) =>
        accounts.handlers[`maker:${vendor}-oauth:login`](accountAction(vendor === 'claude' ? 'anthropic' : vendor, input), input),
      vendorLogout: (vendor: Vendor) =>
        accounts.handlers[`maker:${vendor}-oauth:logout`](accountAction(vendor === 'claude' ? 'anthropic' : vendor)),
      cancelVendorLogin: (vendor: Vendor, input: Cancel) => accounts.handlers[`maker:${vendor}-oauth:cancel`](accountCaller(), input),
      consumeListing: (receipt: string, id: string, agent: Parameters<typeof diagnostics.consumeListingReceipt>[3]) =>
        diagnostics.consumeListingReceipt(admitted(), receipt, id, agent),
      refresh(command: Parameters<typeof models.refresh>[0], input: unknown) {
        return models.refresh(command, input, admitted(), document.reply);
      },
      async rotate() {
        document.admit();
        const signal = models.claim('xd', caller.signal);
        const deliver = () => { signal.throwIfAborted(); document.reply(); };
        caller.registerReplyCheck?.(() => { try { deliver(); return true; } catch { return false; } });
        try { return await models.rotate({ signal, assertBeforeCommit: document.admit }); }
        finally { deliver(); }
      },
      shareCommand: (input: unknown) => shares['provider-share:command']([input], admitted()),
      receivedCatalogs: (include: boolean) => shares['maker:provider-share:received-catalogs']([{ includeCatalog: include }], admitted()),
      setReceivedNote: (id: string, note: string) => shares['provider-share:set-received-note']([owner, id, note], admitted()),
    };
  }
  return { forDocument, close() { lifetime.abort(); imports.close(); } };
}
