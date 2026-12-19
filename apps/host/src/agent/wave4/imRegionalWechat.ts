import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import { TencentIlinkTransport } from '@cindy/wechat-ilink';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { dataOwnerStorageKey } from '../../../../desktop/src/main/dataOwnerPath.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { withBotProfileLocks } from '../../../../desktop/src/main/maker-ipc/botProfileLock.js';
import { captureDomesticImOwnership } from '../../../../desktop/src/main/im/domesticImOwnershipCore.js';
import { assertRegionalDelivery, type createRegionalOwnership } from '../../../../desktop/src/main/im/regionalOwnershipCore.js';
import { createOwnerScopedImSecretStore } from '../../../../desktop/src/main/im/ownerScopedSecretStore.js';
import { domesticImChannels } from '../../../../desktop/src/main/im/domesticImOperationsCore.js';
import { buildWechatAdapter } from '../../../../desktop/src/main/im/wechat/adapter.js';
import { readWechatChannelSettings, resolveWechatWorkingDir } from '../../../../desktop/src/main/im/wechat/channelSettings.js';
import { WECHAT_AUTH_BASE_URL, type WechatIM } from '../../../../desktop/src/main/im/wechat/WechatIMCore.js';
import { createImOrchestrator, type ImOrchestrator } from '../../../../desktop/src/main/im/shared/orchestrator.js';
import { resetImSessionToChannelDefaults } from '../../../../desktop/src/main/im/shared/channelDefaultRouteSync.js';
import { getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import { createHostDomesticSources, type HostDomesticSources } from '../im-electron-decoupled-sources.js';
import { holdImAccountBoundary } from './imAccountBoundaryOwners.js';
import { createImRegionalReadRuntime, type ImRegionalReadPorts } from './imRegionalReadRuntime.js';
import { createImRegionalNotification } from './imRegionalNotification.js';

type Grant = NonNullable<Awaited<ReturnType<ReturnType<typeof createRegionalOwnership>['take']>>['lease']>;
type Turn = Parameters<WechatIM['attachTurnRuntime']>[0];
type Source = ReturnType<typeof createHostDomesticSources>;
type Notification = ReturnType<typeof createImRegionalNotification>;
type Request = NonNullable<Parameters<Source['invoke']>[3]>;
type Ports = ImRegionalReadPorts & Pick<HostDomesticSources, 'providers' | 'fetch'> & {
  partition: ImRegionalReadPorts['partition'] & { credentials: Parameters<typeof createImRegionalNotification>[0]['credentials'] };
  bindWechat?(write: () => void, delivery: () => void, signal: AbortSignal): RegionalWechatBinding;
  desktopProfile: string;
  version: string;
  host: Omit<HostDomesticSources['wechat']['host'], 'secrets'>;
  settings: Omit<HostDomesticSources['settings'], 'withLocks'>;
  holdGeneration(): number;
  isCompatibilityDisabled(): boolean;
  config: Turn['config'];
  publishExpiry: Turn['publishExpiry'];
};

export type RegionalWechatBinding = Pick<Ports, 'host' | 'settings' | 'isCompatibilityDisabled' | 'publishExpiry' | 'config' | 'fetch' | 'version'> & {
  bind(runtime: WechatIM, track: <T>(operation: Promise<T>) => Promise<T>): void;
  dispatch(channel: string, args: readonly unknown[]): unknown;
};

function closed(): never { throw Error('Regional WeChat runtime unavailable'); }

export function createImRegionalWechat(ports: Ports) {
  const reader = createImRegionalReadRuntime(ports);
  const partition = ports.partition;
  let binding: RegionalWechatBinding | undefined;
  const { profile, credentials, realm } = partition;
  const stamp = { ...partition.owner };
  const owner = stamp.dataOwnerId || closed();
  const ownerKey = dataOwnerStorageKey(owner);
  const requests = new AsyncLocalStorage<Request>();
  const pending = new Set<Promise<unknown>>();
  const claims = new Map<string, ReturnType<Grant['reserveCredential']>>();
  const ending = new AbortController();
  const running = new Set<TencentIlinkTransport>();
  const unconfirmed = new Set<TencentIlinkTransport>();
  let phase: 'cold' | 'starting' | 'ready' | 'closing' | 'closed' = 'cold';
  let source: Source | undefined, notification: Notification | undefined, turns: ImOrchestrator | undefined;
  let startup: Promise<void> | undefined, shutdown: Promise<void> | undefined;
  let grant: Grant, delivery: () => void, writable: () => void;
  let disposed = false;

  function track<T>(work: Promise<T>) {
    pending.add(work);
    const done = () => pending.delete(work);
    void work.then(done, done);
    return work;
  }

  async function activate(lease: Grant, checkStartup: () => void) {
    checkStartup();
    if (lease.holder !== 'host' || !ports.version.trim()) closed();
    const admission = ports.admission() ?? closed();
    const snapshot = getCurrentDbClientSnapshot() ?? closed();
    const { client, clientEpoch } = snapshot;
    const generation = ports.holdGeneration();
    const root = ownerScopedUserDataPath();
    const stat = fs.lstatSync(root, { bigint: true });
    if (!client.withMemberDatabase || !stat.isDirectory() || snapshot.userId !== owner) closed();
    function identity() {
      const live = fs.lstatSync(root, { bigint: true });
      if (lease.signal.aborted || isAppSessionBoundaryPending() || ports.isOwnerBoundaryPending() ||
          ports.admission() !== admission || admission.profile !== profile || fs.realpathSync.native(getUserDataDir()) !== profile ||
          !matchesHostIpcOwnerStamp(partition.owner, stamp) || ports.partition !== partition || partition.credentials !== credentials || partition.profile !== profile ||
          partition.realm !== realm || ports.readRealm() !== realm || !matchesHostIpcOwnerStamp(ports.readOwnerStamp(), stamp) ||
          !matchesHostIpcOwnerStamp(getActiveDataOwnerPushStamp(), stamp) || ownerScopedUserDataPath() !== root ||
          live.dev !== stat.dev || live.ino !== stat.ino || getCurrentDbClientSnapshot() !== snapshot ||
          snapshot.clientEpoch !== clientEpoch || snapshot.client !== client || snapshot.userId !== owner) closed();
      partition.assertCurrent();
    }
    function retained() {
      identity();
      assertRegionalDelivery(admission);
      assertRegionalDelivery(lease);
    }
    function admit() {
      identity();
      admission.assertCurrent();
      lease.assertCurrent();
      if (ports.holdGeneration() !== generation) closed();
    }
    admit();
    const lifetime = AbortSignal.any([ending.signal, lease.signal]);
    const boundary = holdImAccountBoundary(profile, stamp, lifetime);
    delivery = () => {
      boundary.assertCurrent();
      retained();
      if (phase === 'closed' || phase === 'closing') closed();
    };
    writable = () => {
      boundary.assertCurrent();
      admit();
      if (phase === 'starting') checkStartup();
      else if (phase !== 'ready') closed();
      if (unconfirmed.size) closed();
    };
    writable();
    binding = ports.bindWechat?.(writable, delivery, lifetime);
    const bound = binding ?? ports;
    const authority: HostDomesticSources['authority'] = {
      owner: () => owner, profileHoldGeneration: () => ports.holdGeneration(),
      captureLease: (instance, holder) => ({ ...instance, holder, signal: lifetime,
        assertCurrent: writable, assertDelivery: delivery }),
    };
    const instanceScope = captureDomesticImOwnership(authority, 'host', 'wechat', 'personal');
    companion = () => {
      if (phase !== 'ready' || !source) closed();
      writable();
      return { scope: instanceScope, im: { updateCompanionBinding: source.runtime.updateCompanionBinding.bind(source.runtime) } };
    };
    const account = { owner, ownerRoot: root, signal: lease.signal, assertRetained: delivery,
      assertWritable: writable, holdGeneration: () => ports.holdGeneration() };
    notification = createImRegionalNotification({
      owner, ownerKey, profile, credentials, desktopProfile: ports.desktopProfile,
      admission: () => ports.admission(), holdGeneration: account.holdGeneration, assertPartitionCurrent: delivery,
      fetch: (url, init, check) => ports.fetch(url, init, check),
      capture() {
        const request = requests.getStore();
        return { owner, holdGeneration: generation, signal: request?.signal ?? lease.signal,
          assertCurrent() { writable(); request?.assertCurrent(); },
          assertDelivery() { delivery(); request?.assertDeliveryCurrent(); } };
      },
    });
    notification.start();
    const store = createOwnerScopedImSecretStore({ userDataDir: () => profile, ownerStorageKey: () => ownerKey,
      readOnlyRecovery: true, isAvailable: () => true,
      encrypt(value) { writable(); return credentials.encrypt(value); },
      decrypt(value) { writable(); return credentials.decrypt(value); } });
    const service = createHostDomesticSources({
      account, authority, providers: ports.providers, fetch: ports.fetch, notification, track,
      botFor: () => 'personal', settings: { ...bound.settings, withLocks: withBotProfileLocks },
      wechat: {
        host: { ...bound.host, secrets: store.secrets }, instanceScope,
        getDbClient() { identity(); return client; },
        isCompatibilityDisabled: () => bound.isCompatibilityDisabled(),
        captureAccountGeneration: () => lease.epoch,
        isAccountGenerationCurrent(token) {
          try { delivery(); return token === lease.epoch; } catch { return false; }
        },
        createTransport({ credentials: binding, onAuthorizationEvent }) {
          writable();
          const bot = binding?.ilinkBotId;
          if (bot && !claims.has(bot)) claims.set(bot, lease.reserveCredential('wechat', bot, () => {
            if (!disposed || pending.size || unconfirmed.size) closed();
          }));
          const claim = bot ? claims.get(bot) : undefined;
          class Transport extends TencentIlinkTransport {
            override async notifyStart(signal: AbortSignal) {
              running.add(this);
              await super.notifyStart(signal);
            }
            override async notifyStop(signal: AbortSignal) {
              unconfirmed.add(this);
              await super.notifyStop(signal);
              unconfirmed.delete(this);
              running.delete(this);
            }
          }
          return new Transport({
            baseUrl: binding?.baseUrl ?? WECHAT_AUTH_BASE_URL,
            token: binding?.botToken, appId: bot, botAgent: 'Cindy/' + ports.version,
            authorizationObserver: onAuthorizationEvent ? { onEvent: onAuthorizationEvent } : undefined,
            fetch(input, init = {}) {
              const url = input.toString();
              const isStop = new URL(url).pathname.endsWith('/ilink/bot/msg/notifystop');
              const check = () => {
                if (isStop) {
                  if (phase === 'closing') {
                    retained();
                    if (claim) assertRegionalDelivery(claim);
                  } else if (phase === 'ready' || phase === 'starting') {
                    admit();
                    claim?.assertCurrent();
                  } else closed();
                } else {
                  writable();
                  if (bound.isCompatibilityDisabled()) closed();
                  claim?.assertCurrent();
                }
                if (binding && !client.withMemberDatabase?.(db => db.prepare(
                  'SELECT 1 FROM wechat_sync_state WHERE is_active = 1 AND binding_epoch = ?',
                ).get(binding.bindingEpoch))) closed();
                init.signal?.throwIfAborted();
              };
              check();
              return track(ports.fetch(url, init, check));
            },
          });
        },
      },
    });
    source = service;
    if (binding) {
      binding.bind(service.runtime, track);
      for (const channel of Object.keys(domesticImChannels) as Parameters<Source['invoke']>[0][]) {
        if (channel.startsWith('wechatBot:') && channel !== 'wechatBot:authorize' && channel !== 'wechatBot:cancel-authorization') {
          binding.host.ipc.handle(channel, args => service.invoke(channel, args as readonly unknown[], undefined, requests.getStore() ?? closed()));
        }
      }
    }
    const adapter = buildWechatAdapter(service.runtime, ports.config);
    adapter.sessions.ensureWorkingDir = bot => { writable(); return resolveWechatWorkingDir(bot, root); };
    turns = createImOrchestrator(adapter, {
      companionBotId() { writable(); return readWechatChannelSettings(root, 'write').companionBotId ?? null; },
    });
    service.runtime.attachTurnRuntime({
      runner: turns.turnRunner, repo: turns.repo, config: ports.config,
      publishExpiry(rows) { writable(); bound.publishExpiry(rows); },
      resetSessionToDefaults(id, config, prepared) {
        writable();
        return resetImSessionToChannelDefaults(id, config, prepared, 'wechat');
      },
    });
    writable();
    await service.runtime.init();
    writable();
    phase = 'ready';
  }

  async function drain() {
    await startup?.catch(() => {});

    const stopped = await Promise.allSettled([source?.runtime.dispose(), notification?.retire()]);
    while (pending.size) await Promise.allSettled([...pending]);
    const failure = stopped.find(r => r.status === 'rejected');
    if (failure) throw failure.reason;
    for (const transport of running) {
      if (grant.signal.aborted && !unconfirmed.has(transport)) continue;
      await transport.notifyStop(grant.signal);
    }
    if (unconfirmed.size) throw Error('WeChat stop unconfirmed');
    await turns?.disposeAllSessions();
    turns?.unregister();
    turns = undefined;
    disposed = true;
    for (const claim of claims.values()) claim.releaseAfterClose();
    claims.clear();
    phase = 'closed';
  }

  function retire() {
    if (phase === 'closed') return Promise.resolve();
    phase = 'closing';
    ending.abort();
    return shutdown ??= drain().finally(() => { shutdown = undefined; });
  }

  async function invoke(ctx: HostIpcHandlerContext, channel: Parameters<Source['invoke']>[0], args: readonly unknown[], operationId?: string) {
    if (phase === 'closing' || phase === 'closed') closed();
    if (channel === 'wecomGroupNotification:get-state') {
      const initial = phase;
      const check = () => {
        if (initial !== phase) closed();
        if (initial === 'ready') delivery();
        else if (initial !== 'cold') closed();
      };
      check();
      const value = reader.getState(ctx);
      check();
      ctx.registerReplyCheck!(() => { try { check(); return true; } catch { return false; } });
      return value;
    }
    if (phase !== 'ready' || !source || ctx.caller !== 'local' || !ctx.callerDocument ||
        !ctx.registerReplyCheck || !ctx.assertCallerAuthorized || channel === 'wechatBot:authorize' ||
        channel === 'wechatBot:cancel-authorization') closed();
    const lifetime = getHostDocumentLifetime(ctx);
    const { callerDocument, signal, assertCallerAuthorized } = ctx;
    const check = () => {
      delivery();
      if (signal.aborted || lifetime.aborted || ctx.signal !== signal || callerDocument !== ctx.callerDocument ||
          lifetime !== getHostDocumentLifetime(ctx) || !matchesHostIpcOwnerStamp(ctx.owner, stamp)) closed();
      assertCallerAuthorized();
    };
    check();
    ctx.registerReplyCheck(() => { try { check(); return true; } catch { return false; } });
    const request = { operationId, signal: AbortSignal.any([lifetime, signal, grant.signal]),
      assertCurrent() { check(); writable(); }, assertDeliveryCurrent: check };
    const current = source;
    return track(requests.run(request, async () => binding && channel.startsWith('wechatBot:')
      ? binding.dispatch(channel, args) : current.invoke(channel, args, undefined, request)));
  }
  let companion: import('./imTeammateTransportBridge.js').ImTeammateTransportPorts['wechat'] = closed;
  return {
    wechat: () => companion(),
    start(lease: Grant, checkStartup: () => void) {
      if (phase !== 'cold') closed();
      phase = 'starting';
      grant = lease;
      startup = activate(lease, checkStartup);
      return startup.catch(async error => {
        await retire();
        throw error;
      });
    },
    invoke, retire,
    assertDrained() { if (phase !== 'closed') closed(); },
    get notifications() {
      if (phase !== 'ready' || !notification) closed();
      const { readState, inspectEnabledPreference, commitEnabledPreference, publishMarkdown } = notification;
      return { readState, inspectEnabledPreference, commitEnabledPreference, publishMarkdown };
    },
  };
}
