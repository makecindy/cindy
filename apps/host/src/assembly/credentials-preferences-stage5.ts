import type { createClaudeNativeCli } from '../../../desktop/src/main/maker-host/claude-native-cli.js';
import type { createGrokOAuthService, GrokDeviceCode } from '../../../desktop/src/main/maker-host/grok-oauth-login.js';
import { checkCredentialLease, createCredentialFiles, createNativeOAuthCommands,
  type CredentialLease, type CredentialFilePorts, type NativeOAuthPorts } from '../../../desktop/src/main/stage5CredentialsCore.js';
import { acceptLegalTerms, developerConnection, listLlamaRepositoryFiles,
  type DeveloperServerSnapshot, type createLspPreferences } from '../../../desktop/src/main/stage5LocalPreferencesCore.js';
import { createTaskWriteRecovery, type TaskRecoveryPorts } from '../../../desktop/src/main/stage5TaskWriteRecoveryCore.js';
import { resolveHfRepository, type LlamaCppDownloadPorts } from '../../../desktop/src/main/local-model-runtime/llamaCppDownloads.js';
import { LEGAL_TERMS_VERSION } from '../../../desktop/src/shared/legalTermsVersion.js';

export interface CredentialsPreferencesPorts<Settings> {
  credentials: CredentialFilePorts;
  oauth: Pick<NativeOAuthPorts, 'effect' | 'authorized'> & {
    claude: Pick<ReturnType<typeof createClaudeNativeCli>, 'runClaudeCliLogin'>;
    xai: Pick<ReturnType<typeof createGrokOAuthService>, 'runGrokOAuthLogin' | 'logoutGrok'>;
    deviceCode(document: object, code: GrokDeviceCode): void;
  };
  tasks: TaskRecoveryPorts;
  withPreferenceWriter<T>(apply: () => T): Promise<T>;
  terms: Parameters<typeof acceptLegalTerms>[1];
  broadcastSettings(): void;
  settings(): Settings;
  lsp: ReturnType<typeof createLspPreferences>;
  developerServer(): Promise<DeveloperServerSnapshot>;
  metadata: LlamaCppDownloadPorts;
}

export function createCredentialsPreferences<Settings>(ports: CredentialsPreferencesPorts<Settings>) {
  const files = createCredentialFiles(ports.credentials);
  const oauth = createNativeOAuthCommands({
    authorized: ports.oauth.authorized,
    effect(provider, action, context) {
      if (provider === 'xai' && action === 'unbind') return ports.oauth.xai.logoutGrok('xai', context.assertCurrent);
      return ports.oauth.effect(provider, action, context);
    },
    login(provider, context, document, method) {
      if (provider === 'claude') return ports.oauth.claude.runClaudeCliLogin(context.signal, undefined,
        { assertCurrent: context.assertCurrent });
      return ports.oauth.xai.runGrokOAuthLogin({
        method, cancellationSignal: context.signal, assertCurrent: context.assertCurrent,
        onDeviceCode(code) { context.assertCurrent(); ports.oauth.deviceCode(document, code); },
      });
    },
  });
  function logout(provider: 'claude' | 'xai', lease: CredentialLease, expected?: CredentialLease['ownerScope']) {
    checkCredentialLease(lease);
    if (expected && (expected.dataOwnerId !== lease.ownerScope?.dataOwnerId ||
      expected.ownerGeneration !== lease.ownerScope?.ownerGeneration)) throw new Error('Provider owner changed');
    return oauth.logout(provider, lease);
  }
  const task = createTaskWriteRecovery(ports.tasks);
  return {
    'safe-storage-store': files.store,
    'safe-storage-remove': files.remove,
    'analytics:legal-terms-accept': (lease: LocalWindowLease) => ports.withPreferenceWriter(() =>
      acceptWindowTerms(lease, check => acceptLegalTerms(LEGAL_TERMS_VERSION, ports.terms, check),
        () => ports.broadcastSettings(), () => ports.settings())),
    'maker:lsp-mode:set': (lease: CredentialLease, enabled: boolean) => ports.withPreferenceWriter(() => {
      const check = () => local(lease);
      check();
      ports.lsp.write(enabled, check);
      return { effective: 'next-session' as const };
    }),
    'local-agent:developer-connection': (lease: CredentialLease) => developerConnection(ports.developerServer, () => local(lease)),
    'maker:claude-oauth:login': (lease: CredentialLease, key?: string) => oauth.login('claude', lease, key),
    'maker:claude-oauth:logout': (lease: CredentialLease, expected?: CredentialLease['ownerScope']) => logout('claude', lease, expected),
    'maker:claude-oauth:cancel': (lease: CredentialLease, key?: string) => {
      local(lease);
      return oauth.captureCancel('claude', lease, key)();
    },
    'maker:xai-oauth:login': (lease: CredentialLease, method?: 'browser' | 'device') => {
      if (method !== undefined && method !== 'device' && method !== 'browser') throw new Error('Invalid xAI login method');
      return oauth.login('xai', lease, undefined, method);
    },
    'maker:xai-oauth:logout': (lease: CredentialLease, expected?: CredentialLease['ownerScope']) => logout('xai', lease, expected),
    'maker:xai-oauth:cancel': (lease: CredentialLease) => {
      local(lease);
      return oauth.captureCancel('xai', lease)();
    },
    'maker:get-plugin-write-access-recovery': (lease: LocalWindowLease, id: unknown) => recoverWindowTask(task, lease, id, false),
    'maker:retry-plugin-write-access': (lease: LocalWindowLease, id: unknown) => recoverWindowTask(task, lease, id, true),
    'maker:llamacpp:files': (lease: CredentialLease, repo: unknown) => listLlamaRepositoryFiles(repo,
      (name, signal) => resolveHfRepository(name, signal, ports.metadata), () => local(lease), lease.signal),
  };
}

type LocalWindowLease = CredentialLease & { assertDelivery?(): void };

function local(lease: CredentialLease) {
  checkCredentialLease(lease);
  if (lease.caller !== 'window') throw new Error('Local task UI required');
}

function delivery(lease: LocalWindowLease) {
  if (!lease.assertDelivery) return undefined;
  return () => {
    lease.signal.throwIfAborted();
    if (!lease.document || lease.caller !== 'window') throw new Error('Local task UI required');
    lease.assertDelivery!();
  };
}

export function acceptWindowTerms<T>(lease: LocalWindowLease, accept: (check: () => void) => void,
  notify: () => void, snapshot: () => T) {
  const check = () => local(lease);
  const deliver = delivery(lease) ?? check;
  accept(check);
  deliver();
  notify();
  deliver();
  return snapshot();
}

export function recoverWindowTask(task: ReturnType<typeof createTaskWriteRecovery>, lease: LocalWindowLease,
  id: unknown, retry: boolean) {
  return task(id, retry, () => local(lease), delivery(lease));
}
