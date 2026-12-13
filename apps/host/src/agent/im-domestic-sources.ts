import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { createDingTalkIM, createWecomIM, type DingTalkIMOptions, type IMHost, type WecomIMOptions } from '@cindy/im';
import { dataOwnerStorageKey, ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { createDomesticProviderCommands, type DomesticImChannel, type DomesticImPorts } from '../../../desktop/src/main/im/domesticImOperationsCore.js';
import { captureDomesticImOwnership, type DomesticImAuthority, type DomesticImScope, type DomesticRuntimeLease } from '../../../desktop/src/main/im/domesticImOwnershipCore.js';
import { createOwnerScopedImSecretStore } from '../../../desktop/src/main/im/ownerScopedSecretStore.js';
import { clearPersonalChannelChoice } from '../../../desktop/src/main/im/shared/personalChannelStore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createDomesticImBindings } from '../assembly/im-domestic-stage5.js';
import type { createCredentialStore } from '../credentials/store.mjs';
import type { HostIpcBinding, HostIpcHandlerContext } from '../ipc-bindings/index.js';
import { hostOutbound } from '../outbound.mjs';
import { assertHostTaskOwner, type HostTaskWriteAdmissionDeps } from './provisional-session-commit.js';

type Platform = 'dingtalk' | 'wecom';
type Channel = Extract<DomesticImChannel, `dingtalkBot:${string}` | `wecomBot:${string}`>;
type Controllers = { dingtalk: ReturnType<typeof createDingTalkIM>; wecom: ReturnType<typeof createWecomIM> };

export interface DomesticImSources extends HostTaskWriteAdmissionDeps {
  profileDir: string;
  credentials: Pick<Awaited<ReturnType<typeof createCredentialStore>>, 'encrypt' | 'decrypt'>;
  slots: Record<Platform, DomesticRuntimeLease>;
  captureBot: DomesticImAuthority['captureLease'];
  assertProfileCurrent(): void;
  broadcast: IMHost['ipc']['broadcast'];
  personalChannelChanged(platform: Platform): void;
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
  cancellation?: AbortSignal;
}

export function createDomesticImSources(ports: DomesticImSources) {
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
        signal: AbortSignal.any([grant.signal, lifetime.signal, ...(request.cancellation ? [request.cancellation] : [])]),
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
      const signal = AbortSignal.any([slot.signal, lifetime.signal, ...(init?.signal ? [init.signal] : [])]);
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
        broadcast(channel, payload) { if (active()) ports.broadcast(channel, payload); },
      },
      httpGetJson: url => json(url),
      httpPostForm: (url, body) => json(url, { method: 'POST', body }),
      fetch,
    };
  }
  const controllers = {} as Controllers;
  const capture = (fallback: (bot: string) => DomesticImScope) => (bot: string) =>
    requests.getStore()?.startup?.forBot(bot) ?? fallback(bot);
  const ding = host('dingtalk');
  const runtime: DomesticImPorts = {
    dingtalk: createDomesticProviderCommands('dingtalk', ding, (im, grant) =>
      controllers.dingtalk = createDingTalkIM(im, { captureOwnership: capture(grant), fetcher: ding.fetch, clientFactory: ports.stream })),
    wecom: createDomesticProviderCommands('wecom', host('wecom'), (im, grant) =>
      controllers.wecom = createWecomIM(im, { captureOwnership: capture(grant), clientFactory: ports.socket })),
    async clearPersonalChannel(platform, expected, check) {
      if (expected !== owner || platform === 'wechat') throw new Error('[OWNER_CHANGED] Wrong personal channel');
      check();
      if (clearPersonalChannelChoice(platform, root) && requests.getStore()?.hold === ports.profileHoldGeneration()) {
        check();
        ports.personalChannelChanged(platform);
      }
    },
  };
  const handlers = createDomesticImBindings({
    authority, runtime: () => runtime,
    botFor: key => key.startsWith('dingtalkBot:') ? slots.dingtalk.bot : key.startsWith('wecomBot:') ? slots.wecom.bot : null,
  });
  const bindings = {} as Record<Channel, HostIpcBinding>;
  for (const key of Object.keys(handlers) as DomesticImChannel[]) {
    if (!key.startsWith('dingtalkBot:') && !key.startsWith('wecomBot:')) continue;
    bindings[key as Channel] = async (args, caller) => {
      const pending = new AbortController();
      const cancel = () => pending.abort();
      const request: Request = { caller, grants: [], hold: ports.profileHoldGeneration(), cancellation: pending.signal };
      writable(request);
      caller.registerReplyCheck?.(() => {
        try { recipient({ ...request, caller }); return true; } catch { return false; }
      });
      caller.signal.addEventListener('abort', cancel, { once: true });
      try {
        const result = await requests.run(request, () => handlers[key](args, caller));
        recipient(request);
        return result;
      } finally {
        caller.signal.removeEventListener('abort', cancel);
        request.caller = undefined;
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
  const detach = ports.attach(controllers);
  return {
    bindings,
    async start(platform: Platform) {
      const request: Request = { grants: [], hold: ports.profileHoldGeneration() };
      await requests.run(request, async () => {
        request.startup = captureDomesticImOwnership(authority, 'host', platform, slots[platform].bot);
        await controllers[platform].init();
        writable(request);
      });
    },
    async dispose() {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      try { detach(); } finally {
        await Promise.all([controllers.wecom.dispose(), controllers.dingtalk.dispose()]);
      }
    },
  };
}
