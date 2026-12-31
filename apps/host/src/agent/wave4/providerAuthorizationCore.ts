import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { pinDirectory } from '../../../../desktop/src/main/utils/pinnedDirectory.js';
import { isOrganizationManagedProvider, storedCustomProviderId } from '@cindy/model-providers';
import type { HostIpcHandlerContext as Caller, HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { runWindowProviderLogin, type LoginMethod } from '../../../../desktop/src/main/host-window-adapters/m7CredentialBroker.js';
import { getActiveCatalog, setDiscoveredProviderModels, setXaiDiscoveredModels } from '../../../../desktop/src/main/maker-host/active-catalog.js';
import { hasCodexAppliedCustomProviderCapability } from '../../../../desktop/src/main/maker-host/codex-custom-provider-route.js';
import { clearCodexAccountUltrafast, getCustomProvider, mergeDiscoveredModelsIntoConfig, updateCustomProviderIfUnchanged } from '../../../../desktop/src/main/maker-host/custom-provider-store.js';
import type { GenericOAuthDeviceCodeProgress } from '../../../../desktop/src/main/maker-host/generic-oauth.js';
import { beginProviderRouteMutation, getProviderRouteCredentialRevision, isProviderRouteMutationInProgress } from '../../../../desktop/src/main/maker-host/provider-route.js';
import { subscriptionAccountKind, CLAUDE_ACCOUNT_RETIRED_REASON } from '../../../../desktop/src/main/maker-host/subscription-account-kind.js';
import { withPiGoogleAiUltra } from '../../../../desktop/src/main/maker-host/pi-google-ai-ultra-catalog.js';
import { PI_GOOGLE_AI_ULTRA_PROVIDER } from '../../../../desktop/src/shared/piGoogleAiUltra.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { requireHostWindowBinding } from '../../ipc/document-lifetime.js';
import type { HostCodexCustomProviderHostChange, HostProviderAdmin } from '../provider-admin.js';
import type { createHostProviderConfig } from '../provider-config.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';
import { captureOAuthDocument } from './providerOAuthSessions.js';
import type { Wave4Scope } from './runtimeOwners.js';

type Ports = {
  config: ReturnType<typeof createHostProviderConfig>;
  scope(caller: Caller): Wave4Scope | null;
  admin(): HostProviderAdmin;
  codex(): HostCodexCustomProviderHostChange | null;
  authority: HostTaskWriteAdmissionDeps;
  changed(): void;
};
type Start = { id: string; ownerId?: string; method?: LoginMethod | 'local' };
type Login = Start | { ticket: string; step: 'run' | 'observe' | 'ack' | 'commit' };
type Logout = { id: string; owner?: HostIpcOwnerStamp; interrupt?: true };
type Progress = GenericOAuthDeviceCodeProgress | { phase: 'browser-url'; url: string };
type Result = { ok: boolean; reason?: string };
type Busy = { ok: false; confirmationRequired: 'codex-image-generation-reload'; busyCount: number };
type Entry = ReturnType<typeof pending>;

function deny(): never {
  throwIpcError('PERMISSION_DENIED', 'Original provider authorization required');
}

function pending(input: Start, origin: Wave4Scope, admit: () => void) {
  const stop = new AbortController();
  const ticket = randomUUID();
  const watching = Promise.withResolvers<void>();
  const announcement = Promise.withResolvers<Progress | null>();
  const ready = Promise.withResolvers<boolean>();
  const approval = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const signal = AbortSignal.any([origin.document.signal, stop.signal, AbortSignal.timeout(600_000)]);
  const startTimeout = setTimeout(() => stop.abort(), 30_000);
  startTimeout.unref();
  const state = { running: false, observing: false, announced: false, acknowledged: false, ready: false, approved: false, committed: false };
  const check = () => {
    signal.throwIfAborted();
    origin.document.assertCurrent();
    admit();
  };
  const present = async (event: Progress) => {
    check();
    if (state.announced) deny();
    state.announced = true;
    announcement.resolve(event);
    await answer.promise;
    check();
  };
  const beforeCommit = async () => {
    check();
    state.ready = true;
    ready.resolve(true);
    announcement.resolve(null);
    await approval.promise;
    check();
  };
  const end = () => {
    clearTimeout(startTimeout);
    watching.resolve();
    ready.resolve(false);
    approval.resolve();
    announcement.resolve(null);
    answer.resolve();
  };
  signal.addEventListener('abort', end, { once: true });
  return { input, origin, ticket, signal, stop, state, startTimeout, check, watching, announcement, answer, ready, approval, beforeCommit, present, end };
}

function resolve(id: string) {
  const provider = withPiGoogleAiUltra(getActiveCatalog()).providers.find(p => p.id === id) ?? deny();
  if (isOrganizationManagedProvider(provider) || provider.auth.method !== 'oauth' ||
      (provider.auth.native && provider.source !== 'user') || !/^[a-z0-9_-]{1,100}$/.test(id)) deny();
  return provider;
}

function current(check: () => void) {
  try { check(); return true; } catch { return false; }
}

async function authorize(ports: Ports, entry: Entry, check: () => void): Promise<Result> {
  const { config } = ports;
  const { input: { id, method }, signal, present, beforeCommit } = entry;
  const provider = resolve(id);
  const subscription = subscriptionAccountKind(id);
  const open = (url: string) => present({ phase: 'browser-url', url });
  const device = (code: GenericOAuthDeviceCodeProgress) => present(code);
  if (method === 'device' && subscription !== 'xai') deny();
  if (id === PI_GOOGLE_AI_ULTRA_PROVIDER) {
    const ultra = config.piGoogleAiUltra;
    signal.addEventListener('abort', ultra.cancelLogin, { once: true });
    try {
      let shown: Promise<void> | undefined;
      const result = await ultra.login(() => current(check), url => {
        shown = open(url);
        void shown.catch(() => entry.stop.abort());
      }, method === 'local' ? 'local' : 'browser', async () => { await shown; await beforeCommit(); check(); });
      if (!result.ok) return { ok: false, reason: signal.aborted ? 'login_cancelled' : result.reason };
      if (!current(check)) {
        if (!result.rollbackCredentials?.()) throwIpcError('INTERNAL', 'Provider authorization rollback failed');
        return { ok: false, reason: 'login_cancelled' };
      }
      await result.afterCommit?.();
      return { ok: true };
    } finally { signal.removeEventListener('abort', ultra.cancelLogin); }
  }
  if (method === 'local') deny();
  if (subscription === 'claude') return { ok: false, reason: CLAUDE_ACCOUNT_RETIRED_REASON };
  if (subscription === 'xai') {
    let shown: Promise<void> | undefined;
    const result = await config.grok.runGrokOAuthLogin({
      method, cancellationSignal: signal, assertCurrent: check, openInWindow: open,
      onDeviceCode(code) {
        shown = device({ phase: 'device-code', ...code });
        void shown.catch(() => entry.stop.abort());
      },
      beforeCommit: async () => { await shown; await beforeCommit(); check(); },
    }, id);
    return { ok: result.ok };
  }
  if (provider.auth.native === 'codex') {
    const accounts = config.codexAccounts;
    const cancel = () => accounts.cancelCodexAccountLogin(id);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      let shown: Promise<void> | undefined;
      const result = await accounts.loginCodexAccount(id, () => current(check), url => {
        if (url) {
          shown = open(url);
          void shown.catch(() => entry.stop.abort());
        }
      }, { beforeCommit: async () => { await shown; await beforeCommit(); check(); } });
      if (!result.ok) return { ok: false, reason: result.reason === 'login_cancelled' ? 'login_cancelled' : 'login_failed' };
      try {
        check();
        if (result.identityChanged) {
          const previous = await getCustomProvider(id);
          check();
          if (previous?.auth?.native !== 'codex' ||
              !await updateCustomProviderIfUnchanged(id, previous, clearCodexAccountUltrafast(previous), undefined,
                { assertWritable: check })) deny();
        }
      } catch {
        if (!result.rollbackCredentials?.()) throwIpcError('INTERNAL', 'Provider authorization rollback failed');
        return { ok: false, reason: 'login_cancelled' };
      }
      return { ok: true };
    } finally { signal.removeEventListener('abort', cancel); }
  }
  const descriptor = provider.auth.oauth ?? deny();
  const key = provider.source === 'user' ? storedCustomProviderId(id) : id;
  const result = await runWindowProviderLogin(config.oauth, { id: key, name: provider.name }, descriptor,
    { check, open, device, beforeCommit }, signal);
  if (result.ok) return { ok: true };
  const cancelled = !result.reason || result.reason === 'login_cancelled';
  return { ok: false, reason: cancelled ? 'login_cancelled' : 'login_failed' };
}

function clearSubscriptionCache(id: string, check: () => void) {
  let directory: ReturnType<typeof pinDirectory>;
  try {
    directory = pinDirectory(ownerScopedUserDataPath(), ownerScopedUserDataPath('model-discovery'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  try {
    check();
    rmSync(join(directory.path, id + '-models.json'), { force: true });
  } finally { directory.close(); }
}

async function discover(config: Ports['config'], provider: ReturnType<typeof resolve>, check: () => void) {
  const oauth = provider.auth.oauth;
  if (provider.source !== 'user' || !oauth) return;
  const id = storedCustomProviderId(provider.id);
  for (const agent of provider.agents) {
    check();
    const upstream = provider.routing[agent]?.upstream;
    if (!upstream) continue;
    const url = oauth.modelsDiscoveryUrl ?? config.oauth.deriveModelsDiscoveryUrl(upstream);
    if (new URL(url).origin !== new URL(upstream).origin) continue;
    const models = await config.oauth.discoverGenericOAuthModels(id, oauth, url, agent, () => current(check));
    if (!models?.length) continue;
    check();
    const previous = await getCustomProvider(id);
    check();
    if (!previous) return;
    const next = mergeDiscoveredModelsIntoConfig(previous, agent, models);
    if (next && await updateCustomProviderIfUnchanged(id, previous, next, undefined, { assertWritable: check })) {
      check();
      await config.list({ migrate: false });
    }
  }
}

async function disconnect(ports: Ports, id: string, check: () => void) {
  const { config } = ports;
  const provider = resolve(id);
  check();
  if (id === PI_GOOGLE_AI_ULTRA_PROVIDER) config.piGoogleAiUltra.logout();
  else if (subscriptionAccountKind(id) === 'xai') config.grok.logoutGrok(id, check);
  else if (provider.auth.native === 'codex') await config.codexAccounts.logoutCodexAccount(id, check);
  else if (!config.oauth.logoutGenericOAuth(storedCustomProviderId(id), check)) deny();
}

export function createProviderAuthorization(ports: Ports) {
  const tickets = new Map<string, Entry>();
  const pendingIds = new Map<string, Entry>();
  const changing = new Set<string>();
  const confirmations = new WeakMap<Wave4Scope['registration'], { id: string; matches: () => boolean }>();
  function capture(caller: Caller) {
    requireHostWindowBinding(caller);
    const scope = ports.scope(caller) ?? deny();
    const { check } = captureOAuthDocument(caller, scope);
    caller.registerReplyCheck?.(() => current(check));
    scope.assertBeforeCommit();
    return scope;
  }
  function forget(entry: Entry) {
    tickets.delete(entry.ticket);
    if (pendingIds.get(entry.input.id) === entry) pendingIds.delete(entry.input.id);
    entry.end();
  }
  async function change(scope: Wave4Scope, id: string, entry?: Entry, interrupt?: true): Promise<Result | Busy> {
    const source = resolve(id);
    const stored = storedCustomProviderId(id);
    const revision = getProviderRouteCredentialRevision(id);
    const signature = JSON.stringify([source.auth, source.routing]);
    const check = () => {
      entry?.check();
      scope.assertBeforeCommit();
      const now = resolve(id);
      if (getProviderRouteCredentialRevision(id) !== revision || JSON.stringify([now.auth, now.routing]) !== signature) deny();
    };
    const reload = hasCodexAppliedCustomProviderCapability(id, 'imageGeneration');
    const codex = reload ? ports.codex() ?? deny() : null;
    const busy = [...(codex?.listBusyLocalSessionIds() ?? [])].sort();
    if (!entry) {
      const proof = confirmations.get(scope.registration);
      confirmations.delete(scope.registration);
      if (interrupt && (proof?.id !== id || !proof.matches())) deny();
      if (busy.length && !interrupt) {
        const admit = captureHostTaskWriteAdmission(ports.authority,
          { owner: scope.registration.owner, signal: scope.document.signal });
        confirmations.set(scope.registration, { id, matches: () => current(() => {
          admit();
          scope.document.assertCurrent();
          if (getProviderRouteCredentialRevision(id) !== revision || codex !== ports.codex() ||
              JSON.stringify([...codex!.listBusyLocalSessionIds()].sort()) !== JSON.stringify(busy)) deny();
        }) });
        return { ok: false, confirmationRequired: 'codex-image-generation-reload', busyCount: busy.length };
      }
    }
    if (changing.has(id) || isProviderRouteMutationInProgress(id)) deny();
    changing.add(id);
    const finish = beginProviderRouteMutation(id);
    const { config } = ports;
    try {
      return await ports.admin().run({ config, admitWrite: check }, async core => {
        core.assertProviderConfigStable(stored);
        const guard = () => { check(); core.assertProviderConfigStable(stored); };
        guard();
        const prepared = await codex?.prepare(guard);
        let finalized = false;
        try {
          guard();
          const result = entry ? await authorize(ports, entry, guard)
            : await disconnect(ports, id, guard).then(() => ({ ok: true }));
          if (!result.ok) return result;
          if (entry) entry.state.committed = true;
          try {
            scope.assertCurrent();
            if (current(guard)) {
              await core.clearCredentialModelSources(id, () => current(guard));
              if (subscriptionAccountKind(id) === 'xai' && current(guard)) {
                setDiscoveredProviderModels(id, 'claude-code', []);
                setXaiDiscoveredModels(null, id);
                clearSubscriptionCache(id, guard);
                if (entry) await config.xaiModelDiscovery.refreshAccount(id, guard).catch(() => false);
              }
              if (source.auth.native === 'codex' && current(guard)) await config.list({ migrate: false });
              if (entry && id === PI_GOOGLE_AI_ULTRA_PROVIDER) await config.piGoogleAiUltra.refreshModels().catch(() => undefined);
              if (entry && current(guard)) await discover(config, source, guard).catch(() => undefined);
            }
          } finally {
            try {
              if (prepared && current(guard)) {
                await prepared.finalize();
                finalized = true;
              }
            } finally {
              finish.commit?.();
              scope.assertCurrent();
              ports.changed();
            }
          }
          return result;
        } finally { if (!finalized) prepared?.cancel(); }
      });
    } finally { finish(); changing.delete(id); }
  }
  async function login(caller: Caller, input: Login): Promise<Progress | Result |
    { ticket: string } | { ended: true } | { accepted: true } | { ready: true }> {
    const scope = capture(caller);
    if ('id' in input) {
      if (tickets.size >= 64 || pendingIds.has(input.id) || changing.has(input.id) ||
          (input.method === 'device' && !input.ownerId) ||
          (input.method === 'local' && (!input.ownerId || input.id !== PI_GOOGLE_AI_ULTRA_PROVIDER)) ||
          (input.ownerId && (!/^[A-Za-z0-9._:-]{1,128}$/.test(input.ownerId) ||
            [...tickets.values()].some(e => e.input.ownerId === input.ownerId)))) deny();
      const revision = getProviderRouteCredentialRevision(input.id);
      const initial = resolve(input.id);
      const auth = JSON.stringify([initial.auth, initial.routing]);
      const admit = captureHostTaskWriteAdmission(ports.authority, { owner: caller.owner, signal: scope.document.signal });
      const entry = pending(input, scope, () => {
        admit();
        const now = resolve(input.id);
        if (revision !== getProviderRouteCredentialRevision(input.id) || auth !== JSON.stringify([now.auth, now.routing])) deny();
      });
      pendingIds.set(input.id, entry);
      tickets.set(entry.ticket, entry);
      entry.signal.addEventListener('abort', () => forget(entry), { once: true });
      return { ticket: entry.ticket };
    }
    const entry = tickets.get(input.ticket);
    if (!entry || entry.origin.registration !== scope.registration) deny();
    const { state } = entry;
    entry.check();
    const prepare = async () => {
      if (!await entry.ready.promise) return { ended: true as const };
      entry.check();
      scope.assertBeforeCommit();
      return { ready: true as const };
    };
    if (input.step === 'observe') {
      if (state.observing) deny();
      state.observing = true;
      entry.watching.resolve();
      const event = await entry.announcement.promise;
      if (!event) return prepare();
      caller.registerReplyCheck?.(() => current(entry.check));
      entry.check();
      scope.assertBeforeCommit();
      return event;
    }
    if (input.step === 'ack') {
      if (!state.observing || !state.announced || state.acknowledged) deny();
      state.acknowledged = true;
      entry.answer.resolve();
      return prepare();
    }
    if (input.step === 'commit') {
      if (!state.ready || state.approved || !state.observing) deny();
      state.approved = true;
      entry.approval.resolve();
      return { accepted: true as const };
    }
    if (state.running || input.step !== 'run') deny();
    state.running = true;
    const abort = () => entry.stop.abort();
    scope.signal.addEventListener('abort', abort, { once: true });
    try {
      await entry.watching.promise;
      clearTimeout(entry.startTimeout);
      entry.check();
      const result = await change(scope, entry.input.id, entry);
      if ('confirmationRequired' in result) deny();
      return result;
    } finally {
      scope.signal.removeEventListener('abort', abort);
      entry.stop.abort();
    }
  }
  function cancel(caller: Caller, input: { ticket: string }) {
    const scope = capture(caller);
    const entry = tickets.get(input.ticket);
    if (entry && entry.origin.registration === scope.registration && !entry.state.committed) entry.stop.abort();
    return { ok: true as const };
  }
  async function logout(caller: Caller, input: Logout): Promise<{ ok: true } | Busy> {
    const scope = capture(caller);
    if (input.owner && (input.owner.dataOwnerId !== caller.owner.dataOwnerId ||
        input.owner.ownerGeneration !== caller.owner.ownerGeneration)) deny();
    const active = pendingIds.get(input.id);
    if (active) deny();
    const result = await change(scope, input.id, undefined, input.interrupt);
    if ('confirmationRequired' in result) return result;
    if (!result.ok) deny();
    return { ok: true };
  }
  return { login, cancel, logout };
}
