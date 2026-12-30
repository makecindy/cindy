import path from 'node:path';
import type { createImRegionalNotification } from './wave4/imRegionalNotification.js';
import type { IMHost } from '@cindy/im';
import { WecomGroupNotificationCore } from '../../../desktop/src/main/wecomGroupNotificationCore.js';
import { captureDomesticImOwnership, type DomesticImAuthority, type DomesticImScope, type DomesticRuntimeLease } from '../../../desktop/src/main/im/domesticImOwnershipCore.js';
import { domesticImChannels, runDomesticImOperation, type DomesticImChannel, type DomesticImPorts, type DomesticScreenOpener } from '../../../desktop/src/main/im/domesticImOperationsCore.js';
import { createDomesticWechatOperations, WechatIM, type WechatIMDeps } from '../../../desktop/src/main/im/wechat/WechatIMCore.js';
import { createWechatMediaStaging } from '../../../desktop/src/main/im/wechat/mediaStagingCore.js';
import { decodeWechatSilkToWav } from '../../../desktop/src/main/im/wechat/silkDecoder.js';
import { createPersonalReplyTarget, type PersonalReplyTransports, type PersonalReplyPorts } from '../../../desktop/src/main/im/shared/botImPersonalAdoptionCore.js';
import { clearPersonalChannelChoice, clearPersonalChannelCompanion, listPersonalChannelsForCompanion, readPersonalChannelChoice, writePersonalChannelChoice } from '../../../desktop/src/main/im/shared/personalChannelStore.js';
import type { PersonalChannelCoreDeps } from '../../../desktop/src/main/im/shared/personalChannelCore.js';
import { hostBlobStore, hostMediaIngest } from '../media-store.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';

type Check = () => void;
type Channel = Extract<DomesticImChannel, `wechatBot:${string}` | `wecomGroupNotification:${string}`>;

interface ImAccount {
  owner: string;
  ownerRoot: string;
  signal: AbortSignal;
  assertRetained(): void;
  assertWritable(): void;
  holdGeneration(): number;
}

function bindAccount(account: ImAccount) {
  const { owner, ownerRoot, signal } = account;
  if (!owner || !path.isAbsolute(ownerRoot)) throw new Error('IM account unavailable');
  function retained() {
    if (account.owner !== owner || account.ownerRoot !== ownerRoot || account.signal !== signal || signal.aborted)
      throw new Error('IM account changed');
    account.assertRetained();
  }
  function enter() {
    const generation = account.holdGeneration();
    const write = () => {
      retained();
      account.assertWritable();
      if (!Number.isSafeInteger(generation) || generation < 0 || account.holdGeneration() !== generation)
        throw new Error('IM hold changed');
    };
    write();
    return write;
  }
  retained();
  return { owner, ownerRoot, retained, enter };
}

export interface HostDomesticSources {
  account: ImAccount;
  authority: DomesticImAuthority;
  notification?: ReturnType<typeof createImRegionalNotification>;
  track?<T>(operation: Promise<T>): Promise<T>;
  botFor(channel: Channel, args: readonly unknown[]): string;
  wechat: Omit<WechatIMDeps, 'openAuthorizationUrl'>;
  settings: Omit<Parameters<typeof createDomesticWechatOperations>[1], 'ownerRoot' | 'committed'>;
  fetch(input: string, init: RequestInit, beforeDispatch: Check): Promise<Response>;
  providers: Pick<DomesticImPorts, 'wecom' | 'dingtalk' | 'clearPersonalChannel'>;
  decodeSilkToWav?: (silk: Uint8Array, signal: AbortSignal) => Promise<Uint8Array>;
}

export function createHostDomesticSources(input: HostDomesticSources) {
  const { owner, ownerRoot, retained, enter } = bindAccount(input.account);
  const { authority, wechat, providers } = input;
  const session = wechat.host;
  const db = wechat.getDbClient();
  const secrets = wechat.host.secrets;
  const current = () => {
    retained();
    if (authority.owner() !== owner || wechat.host !== session || wechat.getDbClient() !== db || wechat.host.secrets !== secrets)
      throw new Error('IM runtime changed');
  };
  const runtime = new WechatIM({
    ...wechat,
    host: { ...session, ipc: { ...session.ipc, broadcast(name, value) {
      try { current(); } catch { return; }
      session.ipc.broadcast(name, value);
    } } },
    getDbClient() { current(); return db; },
    async openAuthorizationUrl() { throw new Error('Requesting screen unavailable'); },
  }, createWechatMediaStaging({
    ownerPath(...parts) { current(); return path.join(ownerRoot, ...parts); },
    blobStore: hostBlobStore,
    ingestMedia(params) {
      current();
      const task = hostMediaIngest.ingestMedia(params, db.drizzle);
      return input.track ? input.track(task) : task;
    },
    decodeSilkToWav(silk, signal) {
      current();
      const work = input.decodeSilkToWav
        ? input.decodeSilkToWav(silk, signal)
        : decodeWechatSilkToWav(silk, signal, hostRuntimeLayout().wechatSilkWorker);
      return input.track ? input.track(work) : work;
    },
  }));
  const regional = input.notification;
  const notifications = regional ? undefined : new WecomGroupNotificationCore((url, init, check) => {
    if (!check) throw new Error('Missing IM write admission');
    check();
    return input.fetch(url, init, check);
  }, secrets);

  async function invoke(channel: Channel, args: readonly unknown[], opener?: DomesticScreenOpener,
    request?: { signal: AbortSignal; assertCurrent(): void; assertDeliveryCurrent(): void; operationId?: string }) {
    if (!Object.hasOwn(domesticImChannels, channel) ||
        !(channel.startsWith('wechatBot:') || channel.startsWith('wecomGroupNotification:')))
      throw new Error('Unsupported IM operation');
    const write = enter();
    current();
    const platform = domesticImChannels[channel];
    const bot = input.botFor(channel, args);
    request?.assertCurrent();
    let original: (DomesticRuntimeLease & { assertDeliveryCurrent?(): void }) | null = null;
    const captured = captureDomesticImOwnership({
      owner: () => authority.owner(),
      profileHoldGeneration: () => authority.profileHoldGeneration(),
      captureLease(instance, holder) {
        const lease = authority.captureLease(instance, holder);
        if (!original) original = lease;
        return lease;
      },
    }, 'host', platform, bot);
    const deliver = () => {
      current();
      if (!original || captured.signal.aborted) throw new Error('IM lease retired');
      request?.assertDeliveryCurrent();
      if (typeof original.assertDeliveryCurrent === 'function') original.assertDeliveryCurrent();
      else if (original.assertDelivery) original.assertDelivery();
      else original.assertCurrent();
    };
    const guard = (scope: DomesticImScope): DomesticImScope => ({
      ...scope,
      signal: request ? AbortSignal.any([scope.signal, request.signal]) : scope.signal,
      assertCurrent() { current(); write(); request?.assertCurrent(); scope.assertCurrent(); },
      assertDelivery() { deliver(); (scope.assertDelivery ?? scope.assertCurrent).call(scope); },
      forBot(id) { return guard(scope.forBot(id)); },
    });
    const strict = guard(captured);
    strict.assertCurrent();
    if (regional && channel.startsWith('wecomGroupNotification:')) {
      const value = await regional.invoke(channel, args, request?.operationId);
      deliver();
      return value;
    }
    const ops = createDomesticWechatOperations(runtime, {
      ...input.settings, ownerRoot: () => ownerRoot, committed: deliver,
    });
    let unbound = false;
    const result = await runDomesticImOperation({
      ...providers,
      notifications: notifications && {
        getState: () => notifications.getState(),
        saveAndTest: (url, message) => notifications.saveAndTest(url, message, undefined, strict),
        test: message => notifications.test(message, undefined, strict),
        setEnabled: enabled => notifications.setEnabled(enabled, strict),
        clear: () => notifications.clear(strict),
      },
      wechat: {
        state: ops.state,
        authorize: (_, open) => ops.authorize(strict, url => { strict.assertCurrent(); return open(url); }),
        cancel: () => ops.cancel(strict),
        async unbind() { await ops.unbind(strict); unbound = true; },
        setCompanion: (id, allow) => ops.setCompanion(id, allow, strict),
        setSyncDesktopReplies: enabled => ops.setSyncDesktopReplies(enabled, strict),
        setLongTaskProcessingNotice: enabled => ops.setLongTaskProcessingNotice(enabled, strict),
        resetWorkingDirectory: () => ops.resetWorkingDirectory(strict),
        setWorkingDirectory: selected => ops.setWorkingDirectory(selected, strict),
      },
      async clearPersonalChannel(platform, account) {
        try { strict.assertCurrent(); } catch { deliver(); return; }
        await providers.clearPersonalChannel(platform, account, strict.assertCurrent);
      },
    }, {
      ...strict,
      assertCurrent() { if (unbound) deliver(); else strict.assertCurrent(); },
      assertDelivery: deliver,
    }, channel, args, opener);
    deliver();
    return result;
  }
  return { runtime, invoke };
}

export interface HostPersonalSources {
  account: ImAccount;
  secrets: IMHost['secrets'];
  connections: Omit<PersonalReplyPorts, 'secrets'>;
  transports: PersonalReplyTransports;
  channels: Pick<PersonalChannelCoreDeps, 'syncProjectWorkspaces' | 'listProjects' | 'projectAlias' | 'projectModel' |
    'readBotStatus' | 'withBotLocks' | 'emitChanged' | 'log'>;
}

export function createHostPersonalSources(input: HostPersonalSources) {
  const { ownerRoot, retained, enter } = bindAccount(input.account);
  const { connections, transports, channels } = input;
  const ownerKey = connections.activeOwnerScopeKey();
  const current = () => {
    retained();
    if (connections.isAppSessionBoundaryPending() || connections.activeOwnerScopeKey() !== ownerKey || !transports.isReady())
      throw new Error('Personal IM runtime changed');
  };
  const switchTarget = createPersonalReplyTarget({ ...connections, secrets: input.secrets }, () => transports);

  function personalChannel(): PersonalChannelCoreDeps {
    const write = enter();
    const check = () => { current(); write(); };
    return {
      ...channels,
      async syncProjectWorkspaces() {
        try { check(); } catch { current(); return; }
        await channels.syncProjectWorkspaces();
      },
      activeOwnerKey: () => ownerKey,
      assertOwnerSettled(key) { current(); if (key !== ownerKey) throw new Error('IM owner changed'); },
      assertWritable(channel) {
        check();
        if (channel !== 'wechat') connections.assertWritable(channel);
      },
      readChoice(channel) { current(); return readPersonalChannelChoice(channel, ownerRoot); },
      writeChoice(channel, patch) { check(); writePersonalChannelChoice(channel, patch, ownerRoot, check); },
      clearChoice(channel) { check(); return clearPersonalChannelChoice(channel, ownerRoot, check); },
      clearCompanion(channel, botId) { check(); return clearPersonalChannelCompanion(channel, botId, ownerRoot, check); },
      listChannelsForCompanion(id) { current(); return listPersonalChannelsForCompanion(id, ownerRoot); },
      switchReplyTarget(channel, commit, options) {
        check();
        return switchTarget(channel, commit, { ...options, assertCurrent: check, assertCommittedOwner: current });
      },
    };
  }
  return { personalChannel };
}
