import type { AgentKind, Provider } from '@cindy/model-providers';
import { createGenericOAuthService } from '../../../../../desktop/src/main/maker-host/generic-oauth.js';
import { createProviderDiagnostics } from '../../../../../desktop/src/main/maker-host/providerDiagnosticsCore.js';
import { createProviderModelFetch } from '../../../../../desktop/src/main/maker-host/providerModelFetchCore.js';
import { createLocalOpenAiAccounts } from '../../../../../desktop/src/main/provider-group/localOpenAiAccountsCore.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import type { OpenAiGroupApiAgent, OpenAiGroupProbeResult } from '../../../../../desktop/src/shared/openAiAccountGroup.js';
import type { LocalProviderKeyChecks } from '../../../../../desktop/src/shared/providerGroup.js';
import { hostOutbound } from '../../../outbound.mjs';
import type { AccountActionControl } from './accountActions.js';

type Outbound = (input: string | URL | Request, init?: RequestInit, beforeDispatch?: () => void) => Promise<Response>;

export interface HostOpenAiAccountCredentials {
  encrypt(value: string): string;
  decrypt(value: string): string;
}

export interface HostOpenAiAccountSourcesOptions {
  credentials(): HostOpenAiAccountCredentials | null;
  readKey(providerId: string, agent: AgentKind): string | null;
  outbound?: Outbound;
  changed?(providerId: string): void;
}

export interface HostOpenAiAccountReads {
  isUnavailable(id: string, agent: AgentKind): boolean;
  isUsable(id: string, model: string, agent: AgentKind): boolean;
}

const accountReads = new WeakMap<object, HostOpenAiAccountReads>();

export function hostOpenAiAccountReads(sources: object | null): HostOpenAiAccountReads | null {
  return sources ? accountReads.get(sources) ?? null : null;
}

const bundleReads = new WeakMap<object, () => HostOpenAiAccountReads | null>();

export function publishHostOpenAiAccountReads(key: object, reads: () => HostOpenAiAccountReads | null): () => void {
  bundleReads.set(key, reads);
  return () => { if (bundleReads.get(key) === reads) bundleReads.delete(key); };
}

export function hostProviderGroupOpenAiAccounts(key: object): HostOpenAiAccountReads | null {
  return bundleReads.get(key)?.() ?? null;
}

export type HostOpenAiAccountSources = ReturnType<typeof createHostOpenAiAccountSources>;

export function createHostOpenAiAccountSources(options: HostOpenAiAccountSourcesOptions) {
  const outbound: Outbound = options.outbound ?? hostOutbound.outboundFetch;
  const refuse = (): never => throwIpcError('PRECONDITION_FAILED', 'Account test requires the original window');
  const unbound: typeof fetch = () => refuse();
  const credentials = () => options.credentials() ?? throwIpcError('PRECONDITION_FAILED', 'Credential store unavailable');
  const oauth = createGenericOAuthService({ fetchImpl: unbound });
  const accounts = createLocalOpenAiAccounts({
    sealer: {
      isEncryptionAvailable: () => options.credentials() !== null,
      encryptString: value => Buffer.from(credentials().encrypt(value), 'base64'),
      decryptString: sealed => credentials().decrypt(sealed.toString('base64')),
    },
    diagnostics: createProviderDiagnostics({
      outboundFetch: unbound, keyReader: (id, agent) => options.readKey(id, agent), oauthProbeTokenReader: () => null,
    }),
    models: createProviderModelFetch({ ...oauth, outboundFetch: unbound }),
  });
  if (options.changed) accounts.setOpenAiGroupAccountChangedListener(options.changed);
  const sources = {
    keyChecks: (): LocalProviderKeyChecks[] => accounts.localOpenAiKeyChecks(),
    accountResult: (row: Provider) => accounts.openAiGroupAccountResult(row),
    probeAccount(id: string, agent?: OpenAiGroupApiAgent, control?: AccountActionControl): Promise<OpenAiGroupProbeResult> {
      if (!control) refuse();
      const { signal } = control!;
      const dispatch = () => { control!.assertWritable(); signal.throwIfAborted(); };
      const fetchImpl: typeof fetch = (input, init) => {
        dispatch();
        return outbound(input, { ...init, redirect: 'error', signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal }, dispatch);
      };
      return accounts.testOpenAiGroupApiAccount(id, fetchImpl, agent, control);
    },
  };
  accountReads.set(sources, {
    isUnavailable: (id, agent) => accounts.isOpenAiGroupAccountUnavailable(id, agent),
    isUsable: (id, model, agent) => accounts.isLocalOpenAiGroupAccountUsable(id, id, model, agent),
  });
  return sources;
}
