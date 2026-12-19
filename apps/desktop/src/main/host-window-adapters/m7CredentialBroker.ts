import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { OAuthProviderDescriptor } from '@cindy/model-providers';
import { isRendererSafeStorageOperationAllowed } from '../../shared/providerSecrets.js';
import { ownerStoragePrefix } from '../secrets/providerSecretOwnerKey.js';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';
import { createCredentialFiles, createNativeOAuthCommands, type CredentialFilePorts, type NativeOAuthPorts,
  type NativeProvider } from '../stage5CredentialsCore.js';
import { createGenericOAuthService, type GenericOAuthStorage } from '../maker-host/generic-oauth.js';
import type { createClaudeNativeCli } from '../maker-host/claude-native-cli.js';
import { createGrokOAuthService, type GrokDeviceCode } from '../maker-host/grok-oauth-login.js';
import { sameProviderOperation, type ProviderOperation } from './m7ProviderPartition.js';

type Codec = {
  isEncryptionAvailable(): boolean;
  getSelectedStorageBackend?(): string;
  encryptString(value: string): Buffer;
};
type Change = Pick<CredentialFilePorts, 'prepare' | 'finalize' | 'cancel' | 'readPreviousXd' | 'notifyXd'>;
export function createDesktopVault(root: string, codec: Codec, change: Change) {
  const physical = fs.realpathSync.native(root);
  const initial = fs.lstatSync(physical, { bigint: true });
  type Intent = { source: ProviderOperation; key: string; value: string | null; pinned: string; discard(): void };
  const issued = new Map<string, Intent>();
  const active = new AsyncLocalStorage<{ scope: ProviderOperation; finalized: boolean; prepared: boolean }>();
  function context() {
    const state = active.getStore();
    if (!state) throw new Error('Missing credential operation');
    return state;
  }
  function check(scope: ProviderOperation, delivery = false) {
    if (delivery) scope.assertDelivery();
    else scope.assertCurrent();
    const stat = fs.lstatSync(physical, { bigint: true });
    if (scope.caller !== 'window' || scope.target.profile !== physical || !stat.isDirectory() ||
      fs.realpathSync.native(root) !== physical || stat.dev !== initial.dev || stat.ino !== initial.ino ||
      stat.birthtimeNs !== initial.birthtimeNs) throw new Error('Credential root changed');
  }
  function pin(owner: string, key: string) {
    const dir = path.join(physical, 'safe-storage');
    const parent = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
    if (!parent) return 'absent';
    if (!parent.isDirectory() || fs.realpathSync.native(dir) !== dir) throw new Error('Invalid vault directory');
    const file = path.join(dir, ownerStoragePrefix(owner) + key + '.enc');
    const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1n)) throw new Error('Invalid credential file');
    return [parent.dev, parent.ino, parent.birthtimeNs, stat?.dev, stat?.ino, stat?.ctimeNs, stat?.size].join('/');
  }
  const files = createCredentialFiles({
    root: physical,
    storageKey: key => ownerStoragePrefix(context().scope.target.owner) + key,
    encrypt(value) {
      if (!codec.isEncryptionAvailable() || codec.getSelectedStorageBackend?.() === 'basic_text' ||
        (process.platform === 'linux' && !codec.getSelectedStorageBackend)) throw new Error('Encryption unavailable');
      const encrypted = codec.encryptString(value);
      if (!encrypted.length || encrypted.equals(Buffer.from(value))) throw new Error('Invalid encryption');
      return encrypted;
    },
    async withWriter(file, apply) {
      const state = context();
      const guard = () => check(state.scope, state.finalized);
      const lock = path.join(physical, '.' + path.basename(file) + '.lock');
      return withCrossProcessLock(lock, { label: 'desktop-credential', beforeAttempt: guard }, async status => {
        if (!status.held) throw new Error('Credential writer busy');
        guard();
        return apply();
      }, state.scope.signal);
    },
    async prepare(key, guard) {
      guard();
      const result = await change.prepare(key, guard);
      context().prepared = result.ok;
      return result;
    },
    async finalize(key, guard) {
      guard();
      const result = await change.finalize(key, guard);
      context().finalized = result.ok;
      return result;
    },
    cancel(key) { if (context().prepared && !context().finalized) { context().prepared = false; change.cancel(key); } },
    notifyXd(value, previous) { check(context().scope); change.notifyXd(value, previous); },
    readPreviousXd: () => change.readPreviousXd(),
  });
  return {
    issue(source: ProviderOperation, key: string, value: string | null) {
      check(source);
      if (typeof key !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(key) ||
        (value !== null && typeof value !== 'string') ||
        !isRendererSafeStorageOperationAllowed(key, value === null ? 'remove' : 'store')) throw new Error('Invalid storage key');
      const pinned = pin(source.target.owner, key);
      const id = randomUUID();
      const discard = () => {
        issued.delete(id);
        clearTimeout(timer);
        source.signal.removeEventListener('abort', discard);
      };
      const timer = setTimeout(discard, 60_000);
      timer.unref();
      source.signal.addEventListener('abort', discard, { once: true });
      issued.set(id, { source, key, value, pinned, discard });
      return { id, discard };
    },
    async execute(scope: ProviderOperation, id: string, action: 'store' | 'remove') {
      check(scope);
      const intent = issued.get(id);
      if (!intent || !sameProviderOperation(intent.source, scope) ||
        (action === 'remove') !== (intent.value === null)) throw new Error('Wrong credential operation');
      intent.discard();
      const { source, key, value } = intent;
      const lease = { ...scope, signal: AbortSignal.any([scope.signal, source.signal]),
        assertCurrent() { check(source); check(scope); },
        assertDelivery() { check(source, true); check(scope, true); } };
      lease.assertCurrent();
      if (pin(scope.target.owner, key) !== intent.pinned) throw new Error('Credential target changed');
      const state = { scope: lease, finalized: false, prepared: false };
      try {
        const result = await active.run(state, async () => value === null ? files.remove(lease, key) : files.store(lease, key, value));
        if (state.finalized) lease.assertDelivery();
        else lease.assertCurrent();
        return result;
      } finally {
        if (state.prepared && !state.finalized) change.cancel(key);
      }
    },
  };
}

export type LoginMethod = 'device' | 'browser';
export interface LoginOperation extends ProviderOperation {
  readonly loginGeneration: string;
  readonly loginKey: string;
}
type Grok = Omit<Parameters<typeof createGrokOAuthService>[0], 'openExternal'>;
type Claude = Pick<ReturnType<typeof createClaudeNativeCli>, 'runClaudeCliLogin'>;
export interface LoginPorts {
  claude(scope: LoginOperation): { cli: Claude; configDir: string };
  xai(scope: LoginOperation): Grok;
  effect: NativeOAuthPorts['effect'];
  authorized(provider: NativeProvider): boolean;
  provider(scope: LoginOperation, id: string, method?: LoginMethod): {
    name: string; descriptor: OAuthProviderDescriptor; storage: GenericOAuthStorage;
    fetch: typeof fetch; managed: boolean;
  };
  open(scope: LoginOperation, url: string): Promise<void>;
  deviceCode(scope: LoginOperation, code: GrokDeviceCode): void;
}

export async function runWindowProviderLogin(
  service: Pick<ReturnType<typeof createGenericOAuthService>, 'runGenericOAuthLogin' | 'cancelGenericOAuthLogin'>,
  provider: { id: string; name: string }, descriptor: OAuthProviderDescriptor,
  window: NonNullable<NonNullable<Parameters<typeof service.runGenericOAuthLogin>[2]>['window']>, signal: AbortSignal,
) {
  signal.throwIfAborted();
  window.check();
  const cancel = () => service.cancelGenericOAuthLogin(provider.id);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return await service.runGenericOAuthLogin(provider, descriptor, { window });
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

export function createDesktopLogins(ports: LoginPorts) {
  return async function execute(scope: LoginOperation, family: 'provider' | NativeProvider,
    id: string, action: 'login' | 'logout', method?: LoginMethod) {
    const check = scope.assertCurrent;
    check();
    const open = async (url: string) => { check(); await ports.open(scope, url); };
    const code = ({ userCode, verificationUrl, expiresAt }: GrokDeviceCode) => {
      check();
      ports.deviceCode(scope, { userCode, verificationUrl, expiresAt });
    };
    if (family === 'provider') {
      const route = ports.provider(scope, id, method);
      if (route.managed) throw new Error('Organization-managed provider');
      const service = createGenericOAuthService({
        async fetchImpl(input, init) {
          check();
          const response = await route.fetch(input, init);
          check();
          return response;
        },
      });
      service.configureGenericOAuth({ openExternal: open, storage: {
        read(key) { check(); return route.storage.read(key); },
        readStrict(key) { check(); return route.storage.readStrict(key); },
        write(key, value) { check(); return route.storage.write(key, value); },
        remove(key) { check(); return route.storage.remove(key); },
      } });
      check();
      if (action === 'logout') return { ok: service.logoutGenericOAuth(id) };
      const result = await runWindowProviderLogin(service, { id, name: route.name }, route.descriptor,
        { check, open, device: async input => code(input) }, scope.signal);
      return { ok: result.ok };
    }
    const backend = family === 'xai' ? ports.xai(scope) : undefined;
    const grok = backend && createGrokOAuthService({
      ...backend, openExternal: open,
      async outboundFetch(input, init) {
        check();
        const response = await backend.outboundFetch(input, init);
        check();
        return response;
      },
      getProviderSecretStore() {
        const store = backend.getProviderSecretStore();
        return {
          get(key) { check(); return store.get(key); },
          set(key, value) { check(); return store.set(key, value); },
          remove(key) { check(); return store.remove(key); },
        };
      },
    });
    const native = createNativeOAuthCommands({
      authorized: p => ports.authorized(p),
      login(provider, context) {
        context.assertCurrent();
        if (provider === 'claude') {
          const { cli, configDir } = ports.claude(scope);
          return cli.runClaudeCliLogin(context.signal, configDir, { assertCurrent: context.assertCurrent });
        }
        return grok!.runGrokOAuthLogin({ method, cancellationSignal: context.signal,
          assertCurrent: context.assertCurrent, onDeviceCode: code });
      },
      effect(provider, effect, context) {
        context.assertCurrent();
        if (provider === 'xai' && effect === 'unbind') return grok!.logoutGrok('xai', context.assertCurrent);
        return ports.effect(provider, effect, context);
      },
    });
    if (action === 'logout') return native.logout(family, scope);
    const result = await native.login(family, scope, scope.loginKey, method);
    return { ok: result.ok, authorized: result.authorized };
  };
}
