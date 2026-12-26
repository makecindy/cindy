import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { createDingTalkIM, createWecomIM, type DingTalkIMOptions, type IMHost, type WecomIMOptions } from '@cindy/im';
import { dataOwnerStorageKey, ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { createDomesticProviderCommands, type DomesticImChannel, type DomesticImPorts } from '../../../desktop/src/main/im/domesticImOperationsCore.js';
import { captureDomesticImOwnership, type DomesticImAuthority, type DomesticImScope, type DomesticRuntimeLease } from '../../../desktop/src/main/im/domesticImOwnershipCore.js';
import { createOwnerScopedImSecretStore } from '../../../desktop/src/main/im/ownerScopedSecretStore.js';
import type { DocumentRegistration, RequestDocumentScope } from '../assembly/request-document.js';
import type { ImRegionalPush, RegistrationOperation } from './wave4/imRegionalPush.js';
import { imChatMembersAllowed } from '../../../desktop/src/main/im/shared/chatSettingsStore.js';
import { imChatMemberSettingsBotId } from '../../../desktop/src/main/im/shared/guestGate.js';
import { clearPersonalChannelChoice } from '../../../desktop/src/main/im/shared/personalChannelStore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createDomesticImBindings } from '../assembly/im-domestic-stage5.js';
import type { createCredentialStore } from '../credentials/store.mjs';
import type { HostIpcBinding, HostIpcHandlerContext } from '../ipc-bindings/index.js';
import { hostOutbound } from '../outbound.mjs';
import { assertHostTaskOwner, type HostTaskWriteAdmissionDeps } from './provisional-session-commit.js';

type Platform = 'dingtalk' | 'wecom';
type Channel = Extract<DomesticImChannel, `dingtalkBot:${string}` | `wecomBot:${string}`>;
type Controllers = {
  dingtalk: ReturnType<typeof createDingTalkIM>;
  wecom: ReturnType<typeof createWecomIM>;
  lifecycle?(platform: Platform, action: 'stop' | 'start' | 'clear', check: () => void): Promise<void>;
};

export interface DomesticImSources extends HostTaskWriteAdmissionDeps {
  profileDir: string;
  credentials: Pick<Awaited<ReturnType<typeof createCredentialStore>>, 'encrypt' | 'decrypt'>;
  slots: Record<Platform, DomesticRuntimeLease>;
  captureBot: DomesticImAuthority['captureLease'];
  assertProfileCurrent(): void;
  broadcast: IMHost['ipc']['broadcast'];
  personalChannelChanged(platform: Platform | 'wechat'): void;
  regional?: {
    captureDocument(caller: HostIpcHandlerContext): RequestDocumentScope | null;
    canSendToDocument?(registration: DocumentRegistration, channel: string): boolean;
    push: ImRegionalPush;
    isPackaged: boolean;
  };
  attach(im: Controllers): () => void;
  media: IMHost['media'];
  files: IMHost['files'];
  fetch?: typeof hostOutbound.outboundFetch;
  stream?: DingTalkIMOptions['clientFactory'];
  socket?: WecomIMOptions['clientFactory'];
}

interface Request {
  caller?: HostIpcHandlerContext;
  grants: DomesticRuntimeLease[];
  hold: number;
  startup?: DomesticImScope;
  cancellation?: AbortController;
  document?: RequestDocumentScope;
  operation?: RegistrationOperation;
}

export function createDomesticImSources(ports: DomesticImSources) {
  const regional = ports.regional;
  const stamp = { ...ports.readOwnerStamp() };
  const owner = stamp.dataOwnerId;
  if (!owner) throw new Error('[OWNER_CHANGED] Domestic IM requires an account');
  const profile = ports.profileDir;
  const ownerKey = dataOwnerStorageKey(owner);
  const root = ownerScopedPath(profile, owner);
  const slots = { ...ports.slots };
  const lifetime = new AbortController();
  const requests = new AsyncLocalStorage<Request>();
  function account() {
    lifetime.signal.throwIfAborted();
    assertHostTaskOwner(ports, stamp);
    ports.assertProfileCurrent();
    if (profile !== ports.profileDir) throw new Error('[OWNER_CHANGED] Profile replaced');
  }
  function recipient(request: Request, delivery = true) {
    account();
    if (request.caller) {
      request.document?.assertCurrent();
      request.caller.signal.throwIfAborted();
      request.caller.assertCallerAuthorized?.();
      assertHostTaskOwner(ports, request.caller.owner);
    }
    for (const grant of request.grants) {
      grant.signal.throwIfAborted();
      if (delivery && grant.assertDelivery) grant.assertDelivery();
      else grant.assertCurrent();
    }
  }
  function writable(request: Request) {
    recipient(request, false);
    request.cancellation?.signal.throwIfAborted();
    request.operation?.assertCurrent();
    ports.assertWritable();
    if (request.hold !== ports.profileHoldGeneration()) throw new Error('[PRECONDITION_FAILED] Domestic IM hold changed');
  }
  const authority: DomesticImAuthority = {
    owner: () => owner,
    profileHoldGeneration: () => ports.profileHoldGeneration(),
    captureLease(instance, holder) {
      const request = requests.getStore();
      if (!request || instance.platform === 'wechat' || holder !== 'host') return null;
      writable(request);
      const slot = slots[instance.platform];
      const grant = instance.bot === slot.bot ? slot : ports.captureBot(instance, holder);
      if (!grant) return null;
      request.grants.push(grant);
      return {
        owner: grant.owner, bot: grant.bot, platform: grant.platform, holder: grant.holder,
        signal: AbortSignal.any([grant.signal, lifetime.signal, ...(request.cancellation ? [request.cancellation.signal] : [])]),
        assertCurrent: () => writable(request),
        assertDelivery: () => recipient(request),
      };
    },
  };
  function host(platform: Platform): IMHost & { fetch: typeof globalThis.fetch } {
    const slot = slots[platform];
    function check() {
      const request = requests.getStore();
      if (request) writable(request);
      else {
        account();
        ports.assertWritable();
      }
      slot.signal.throwIfAborted();
      slot.assertCurrent();
    }
    function active() {
      try { check(); return true; } catch { return false; }
    }
    const { secrets } = createOwnerScopedImSecretStore({
      userDataDir: () => profile, ownerStorageKey: () => ownerKey,
      readOnlyRecovery: true, isAvailable: active,
      encrypt(value) {
        check();
        const result = ports.credentials.encrypt(value);
        check();
        return result;
      },
      decrypt: value => ports.credentials.decrypt(value),
    });
    const fetch: typeof globalThis.fetch = (input, init) => {
      check();
      const cancellation = requests.getStore()?.cancellation;
      const signal = AbortSignal.any([slot.signal, lifetime.signal, ...(cancellation ? [cancellation.signal] : []), ...(init?.signal ? [init.signal] : [])]);
      return (ports.fetch ?? hostOutbound.outboundFetch)(input, { ...init, signal, redirect: 'error' }, check);
    };
    const json = async (url: string, init?: RequestInit) => {
      const response = await fetch(url, init);
      return { status: response.status, body: await response.json() };
    };
    return {
      accountScope: {
        capture: () => active() ? stamp : null,
        isCurrent: token => token === stamp && active(),
        async run(token, run) {
          if (token !== stamp) throw new Error('[OWNER_CHANGED] Domestic IM account replaced');
          check();
          return run();
        },
      },
      secrets: {
        isAvailable: active,
        read(name) { check(); return secrets.read(name); },
        write(name, value) { check(); return secrets.write(name, value); },
        remove(name) {
          check();
          if (!secrets.removeConfirmed?.(name)) throw new Error('[IO_ERROR] Domestic IM credential removal failed');
        },
      },
      paths: { wecomMediaDir: path.join(root, 'wecom-media'), feishuMediaDir: path.join(root, 'feishu-media') },
      files: ports.files, media: ports.media,
      ipc: {
        throwIpcError,
        handle() { throw new Error('Direct IPC registration unavailable'); },
        broadcast(channel, payload) {
          if (!active()) return;
          if (!regional) return ports.broadcast(channel, payload);
          if (channel !== 'wecomBot:registration-status') {
            regional.push.publish(channel, controllers[platform], payload);
            return;
          }
          const request = requests.getStore();
          const event = payload as { status: string; runId: number };
          if (request?.operation && event.status === 'success' && event.runId === request.operation.runId) {
            request.operation = undefined;
          }
          regional.push.registrationEvent(channel, controllers.wecom, payload);
        },
      },
      httpGetJson: url => json(url),
      httpPostForm: (url, body) => json(url, { method: 'POST', body }),
      fetch,
    };
  }
  const controllers = {} as Controllers;
  const capture = (fallback: (bot: string) => DomesticImScope) => (bot: string) =>
    bot === 'personal' ? throwIpcError('INVALID_PARAMS', 'Reserved IM identity') :
      requests.getStore()?.startup?.forBot(bot) ?? fallback(bot);
  const ding = host('dingtalk');
  const wecom = createDomesticProviderCommands('wecom', host('wecom'), (im, grant) =>
    controllers.wecom = createWecomIM(im, {
      captureOwnership: capture(grant), clientFactory: ports.socket,
      shouldAnnounceLifecycle: () => regional?.isPackaged === true || process.env.XDT_PASSIVE_SHARED_USER_DATA !== '1',
      admitMember(chatId) {
        account();
        slots.wecom.assertCurrent();
        const botId = imChatMemberSettingsBotId('wecom', controllers.wecom.getConfigState().botId ?? '', root);
        return imChatMembersAllowed('wecom', botId, chatId, root);
      },
    }));
  let registration: RegistrationOperation | undefined;
  const runtime: DomesticImPorts = {
    dingtalk: createDomesticProviderCommands('dingtalk', ding, (im, grant) =>
      controllers.dingtalk = createDingTalkIM(im, { captureOwnership: capture(grant), fetcher: ding.fetch, clientFactory: ports.stream })),
    async wecom(channel, args, scope) {
      if (!regional) return wecom(channel, args, scope);
      const request = requests.getStore();
      if (!request?.document) throwIpcError('PERMISSION_DENIED', 'Original IM document required');
      if (channel === 'wecomBot:registration-cancel') {
        const runId = (args[0] as { runId?: unknown } | undefined)?.runId;
        if (!regional.push.cancel('personal', request.document, runId)) throwIpcError('PERMISSION_DENIED', 'Wrong IM registration');
        return { ok: true };
      }
      if (channel === 'wecomBot:set-config' || channel === 'wecomBot:reconnect'
        || channel === 'wecomBot:disconnect' || channel === 'wecomBot:set-lifecycle-announcement') {
        if (regional.canSendToDocument && !regional.canSendToDocument(request.document.registration, 'wecomBot:status-changed')) {
          throwIpcError('PRECONDITION_FAILED', 'Originating-window regional delivery unavailable');
        }
        if (!regional.push.subscribe('wecomBot', request.document, controllers.wecom)) {
          throwIpcError('PRECONDITION_FAILED', 'IM subscription unavailable');
        }
      }
      if (channel === 'wecomBot:disconnect') registration?.abandon();
      if (channel !== 'wecomBot:registration-begin') return wecom(channel, args, scope);
      if (regional.canSendToDocument && (
        !regional.canSendToDocument(request.document.registration, 'wecomBot:registration-status')
        || !regional.canSendToDocument(request.document.registration, 'wecomBot:status-changed')
      )) {
        throwIpcError('PRECONDITION_FAILED', 'Originating-window regional delivery unavailable');
      }
      registration?.abandon();
      const op = regional.push.begin('personal', request.document, {
        instance: controllers.wecom,
        cancel(runId) {
          if (!scope.signal.aborted) wecom('wecomBot:registration-cancel', [{ runId }], scope);
        },
      });
      if (!op) throwIpcError('PRECONDITION_FAILED', 'Registration target unavailable');
      registration = request.operation = op;
      op.signal.addEventListener('abort', () => {
        if (registration === op) registration = undefined;
        if (request.operation === op) request.cancellation?.abort();
      }, { once: true });
      try {
        const result = await wecom(channel, args, scope) as { ok: boolean; runId?: number };
        if (!result.ok) request.operation = undefined;
        else if (!op.bind(result.runId)) throwIpcError('PRECONDITION_FAILED', 'Registration retired');
        return result;
      } finally {
        if (op.runId === null) op.abandon();
      }
    },
    async clearPersonalChannel(platform, expected, check) {
      account();
      ports.assertWritable();
      if (expected !== owner) throw new Error('[OWNER_CHANGED] Wrong personal channel');
      const hold = requests.getStore()?.hold ?? ports.profileHoldGeneration();
      check();
      if (clearPersonalChannelChoice(platform, root) && hold === ports.profileHoldGeneration()) {
        check();
        ports.personalChannelChanged(platform);
      }
    },
  };
  const handlers = createDomesticImBindings({
    authority, runtime: () => runtime,
    botFor: key => key.startsWith('dingtalkBot:') ? slots.dingtalk.bot : key.startsWith('wecomBot:') ? slots.wecom.bot : null,
  });
  const tasks = new Set<Promise<unknown>>();
  const bindings = {} as Record<Channel, HostIpcBinding>;
  for (const key of Object.keys(handlers) as DomesticImChannel[]) {
    if (!key.startsWith('dingtalkBot:') && !key.startsWith('wecomBot:')) continue;
    bindings[key as Channel] = async (args, caller) => {
      const pending = new AbortController();
      const cancel = () => pending.abort();
      const document = regional?.captureDocument(caller) ?? undefined;
      if (regional && !document) throwIpcError('PERMISSION_DENIED', 'Original IM document required');
      const request: Request = { caller, document, grants: [], hold: ports.profileHoldGeneration(), cancellation: pending };
      writable(request);
      if (regional && document && (key === 'wecomBot:get-status' || key === 'dingtalkBot:get-state')) {
        const platform = key === 'wecomBot:get-status' ? 'wecom' : 'dingtalk';
        if (!regional.push.subscribe(`${platform}Bot`, document, controllers[platform]))
          throwIpcError('PRECONDITION_FAILED', 'IM subscription unavailable');
      }
      caller.registerReplyCheck?.(() => {
        try { recipient({ ...request, caller, document }); return true; } catch { return false; }
      });
      const signal = document?.signal ?? caller.signal;
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const task = requests.run(request, async () => handlers[key](args, caller));
        tasks.add(task);
        const result = await task.finally(() => tasks.delete(task));
        recipient(request);
        return result;
      } catch (error) {
        request.operation?.abandon();
        throw error;
      } finally {
        signal.removeEventListener('abort', cancel);
        request.caller = undefined;
        request.document = undefined;
      }
    };
  }
  account();
  for (const platform of ['dingtalk', 'wecom'] as const) {
    const slot = slots[platform];
    if (slot.owner !== owner || slot.platform !== platform || slot.holder !== 'host' || !slot.bot)
      throw new Error('[UNSUPPORTED_CAPABILITY] Missing domestic IM handoff');
    slot.signal.throwIfAborted();
    slot.assertCurrent();
  }
  if (regional) controllers.lifecycle = async (platform, action, check) => {
    const slot = slots[platform];
    const caller = { ...slot, assertCurrent: check };
    const request: Request = { grants: [caller], hold: ports.profileHoldGeneration() };
    writable(request);
    const task = requests.run(request, async () => {
      request.startup = captureDomesticImOwnership(authority, 'host', platform, slot.bot);
      const im = controllers[platform];
      writable(request);
      if (action === 'stop') await im.dispose(true);
      else if (action === 'start') await im.init(true);
      else await im.clearCredentials();
      writable(request);
    });
    tasks.add(task);
    try { await task; }
    finally {
      request.grants.shift();
      tasks.delete(task);
    }
  };
  const detach = ports.attach(controllers);
  let detached = false, closing: Promise<void> | undefined;
  return {
    bindings, providers: runtime,
    async start(platform: Platform) {
      const request: Request = { grants: [], hold: ports.profileHoldGeneration() };
      await requests.run(request, async () => {
        request.startup = captureDomesticImOwnership(authority, 'host', platform, slots[platform].bot);
        await controllers[platform].init(true);
        writable(request);
      });
    },
    dispose(): Promise<void> {
      if (closing) return closing;
      const job = Promise.withResolvers<void>();
      closing = job.promise;
      lifetime.abort();
      const work = [
        async () => { if (!detached) { await detach(); detached = true; } },
        () => controllers.wecom.dispose(true),
        () => controllers.dingtalk.dispose(true),
        () => Promise.allSettled(tasks),
      ];
      void Promise.allSettled(work.map(async run => run())).then(results => {
        if (results.some(result => result.status === 'rejected')) {
          closing = undefined;
          job.reject(new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED'));
        } else job.resolve();
      });
      return job.promise;
    },
  };
}
