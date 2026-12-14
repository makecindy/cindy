import { AsyncLocalStorage } from 'node:async_hooks';
import type { createHostConfirmations } from '../../host-confirmations.js';
import { getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import { createAccountRuntime, type AccountRuntimePorts } from './accountRuntime.js';
import { createCloudSshRuntime, type CloudSshRuntimePorts } from './cloudSshRuntime.js';
import { createWave4CredentialsSshBridge } from './credentialsSshBridge.js';
import { cloudSettingsSessionChannels } from '../presweep/cloudSettingsSessionOwner.js';
import { createPluginCredentialRuntime } from './pluginCredentialRuntime.js';
import { createIconRuntime, type IconRuntimePorts } from './iconRuntime.js';
import { createHostMarketServiceOwner } from '../../plugins/marketServiceOwner.js';
import { createWallpaperRuntime, type WallpaperRuntimePorts } from './wallpaperRuntime.js';
import { createModelExecutionRuntime, type ExecutionOwnerPorts } from './modelExecutionRuntime.js';
import { createBotCommitRuntime } from './botCommitRuntime.js';
import { createSessionWriteRuntime, type SessionWriteRuntimePorts } from './sessionWriteRuntime.js';
import { getActiveAppSession, onAppSessionCommitted } from '../../../../desktop/src/main/appSessionState.js';
import { createDeletionReplyOwner } from '../../ipc/document-lifetime.js';
import { createAccountDeletionCommit } from './accountDeletionCommit.js';
import { realpathSync } from 'node:fs';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { DeviceOpsPorts } from './deviceOpsBridge.js';
import { createAgentTerminationExecutor } from '../../assembly/agent-termination-executor.js';
import { createOrcaWorkerLifecycleCommands } from '../../../../desktop/src/main/maker-ipc/orcaWorkerLifecycleCore.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { createOfficialAndTeammateRuntime, type ImOwnerPorts } from './officialAndTeammateRuntime.js';
import type { createHostModelAccess } from '../model-access.js';
import { bindGitReviewWriteSource, type GitReviewSourceWrite } from '../m10/gitReviewWriteSource.js';
import type { MediaDocument, createMediaDraftProtector } from './mediaDraftProtector.js';

type Request = HostIpcHandlerContext;
type Check = () => void;
type Lease = AdmissionLease & NonNullable<ReturnType<DeviceOpsPorts['admission']>>;
type Rotate = ReturnType<typeof createHostModelAccess>['rotateForOwner'];
type DeviceInputs = Pick<DeviceOpsPorts, 'profileDir' | 'admission' | 'heldReason' | 'orca' | 'maker' | 'git'
  | 'readOwnerStamp' | 'assertWritable' | 'isOwnerBoundaryPending' | 'profileHoldGeneration'>;
type Media = Pick<ReturnType<typeof createMediaDraftProtector>, 'enrollDocument' | 'capture'>;
type Owner = Request['owner'];

export interface Wave4Scope extends RequestDocumentScope {
  readonly document: MediaDocument;
  assertBeforeCommit(): void;
}

type ExternalArea = 'records' | 'accountMarket' | 'chatRooms' | 'sessionTools' | 'plugins' | 'cloudSsh' | 'credentials' | 'models' | 'wallpaper';
type RequestOperation = (payload: unknown) => Promise<unknown>;
type CaptureOperation = (operation: string, request: Request, scope: Wave4Scope) => RequestOperation | null;

export interface Wave4OwnerSources {
  current(): boolean;
  rotate(scope: Parameters<Rotate>[0]): ReturnType<Rotate>;
  im: ImOwnerPorts;
  batch?: BatchOnePorts;
  extensions?: Partial<Record<ExternalArea, CaptureOperation>>;
}

interface OwnerPorts extends DeviceInputs {
  instanceId: string;
  admission(): Lease | null;
  signedOut?: () => Promise<AccountInputs>;
  captureDocument(req: Request, lease: { assertCurrent(): void }): RequestDocumentScope | null;
}

function retired(): never {
  throw new Error('[PRECONDITION_FAILED] Original Host runtime unavailable');
}

type DeletionPorts = Parameters<typeof createDeletionReplyOwner>[0];
export interface DeletionRetirement {
  store: DeletionPorts['store'];
  busy(): boolean;
  handoff(): Promise<void>;
  suspend(account: Parameters<DeletionPorts['suspend']>[0]): ReturnType<DeletionPorts['suspend']> & {
    committed(): void;
    finished(): void;
  };
}
type AccountInputs = Omit<AccountRuntimePorts, 'profileDir' | 'nativeInstance' | 'registeredDocument' |
  'signedOutDocument' | 'admission' | 'profileHoldGeneration' | 'assertWritable'> & { deletion?: DeletionRetirement };
interface WindowBinding {
  role: 'main' | 'secondary';
  progress?: WallpaperRuntimePorts['progress'];
}
type Requests = WeakMap<Request, Wave4Scope>;
type Market = Parameters<typeof createHostMarketServiceOwner>[0];
type Model = Omit<Parameters<typeof createModelExecutionRuntime>[0], keyof ExecutionOwnerPorts>;
type Bots = Omit<Parameters<typeof createBotCommitRuntime>[0], keyof ExecutionOwnerPorts>;

export interface BatchOnePorts {
  realm(): string;
  account?: AccountInputs;
  cloud?: Omit<NonNullable<CloudSshRuntimePorts['cloud']>, 'lifetime'>;
  ssh?(request: Request): CloudSshRuntimePorts['ssh'];
  plugin?: Parameters<typeof createPluginCredentialRuntime>[0]['runtime'];
  icons?: Pick<IconRuntimePorts, 'guardedFetch' | 'partition'>;
  market?: Market;
  wallpaper?: Pick<WallpaperRuntimePorts, 'source' | 'assertWriterCurrent'>;
  models?: Model;
  records?: Bots;
  sessions?: Pick<SessionWriteRuntimePorts, 'queue' | 'orca' | 'publish'>;
}

type NativeSources = {
  icons?: NonNullable<BatchOnePorts['icons']>;
  commitSignedOut?: AccountInputs['commitSignedOut'];
  discovery?: Partial<Model['discovery']>;
  onClaudeModels?: Model['onClaudeModels'];
};

const lifecycle = [
  'auth:contact-change:request-current-code', 'auth:contact-change:verify-current-code',
  'auth:contact-change:request-new-code', 'auth:contact-change:confirm', 'auth:contact-change:cancel',
  'auth:qr-handoff:create', 'auth:qr-handoff:state', 'auth:qr-handoff:decide',
  'auth:account-deletion:request-challenge', 'auth:account-deletion:confirm',
] as const;
const models = ['maker:provider:models-refresh', 'maker:provider:models-auto-refresh',
  'maker:provider:models-rediscover', 'model-groups:apply-switch-offer'] as const;
const sshCommands = ['maker:remote-ssh:add', 'maker:remote-ssh:update', 'maker:remote-ssh:remove', 'worktree:generate-name'] as const;

function isReceipt(name: string): name is 'auth:account-deletion:get-status' | 'auth:account-deletion:clear-receipt' {
  return name === 'auth:account-deletion:get-status' || name === 'auth:account-deletion:clear-receipt';
}

function guestScope(req: Request, registration: DocumentRegistration, verify: Check) {
  if (!req.registerReplyCheck || !req.onReplyFinished || !req.assertCallerAuthorized) return null;
  const finished = new AbortController();
  const signal = AbortSignal.any([req.signal, registration.signal, finished.signal]);
  const check = () => {
    signal.throwIfAborted();
    verify();
    req.assertCallerAuthorized!();
  };
  check();
  req.onReplyFinished(() => finished.abort());
  req.registerReplyCheck(() => { try { check(); return true; } catch { return false; } });
  return { registration, signal, assertCurrent: check };
}

interface Receipts {
  committed: WeakMap<Request, Check>;
  connections: WeakMap<Request, AbortSignal>;
}
type Confirmations = ReturnType<typeof createHostConfirmations>;
const confirmDeletion = 'auth:account-deletion:confirm';

function confirmationDocuments(host: Confirmations, receipts: Receipts): Confirmations {
  const bound = new WeakMap<Request, Request>();
  function bind(handle: { bindAuthenticatedRequest(req: Request): boolean }, req: Request, connection: AbortSignal) {
    if (bound.has(req)) retired();
    const view: Request = { ...req, registerReplyCheck: req.registerReplyCheck && (check => {
      req.registerReplyCheck!(() => {
        const receipt = receipts.committed.get(req);
        if (!receipt) return check();
        try { receipt(); return true; } catch { return false; }
      });
    }) };
    if (!handle.bindAuthenticatedRequest(view)) return false;
    bound.set(req, view);
    receipts.connections.set(req, connection);
    return true;
  }
  return {
    ...host,
    connect(...args) {
      const disconnect = host.connect(...args);
      const stream = new AbortController();
      return Object.assign(() => { stream.abort(); disconnect(); }, {
        registerDocument(...args: Parameters<typeof disconnect.registerDocument>) {
          const handle = disconnect.registerDocument(...args);
          if (!handle) return null;
          const window = new AbortController();
          const connection = AbortSignal.any([stream.signal, window.signal]);
          return { ...handle, retire() { window.abort(); handle.retire(); },
            bindAuthenticatedRequest: (req: Request) => bind(handle, req, connection) };
        },
      });
    },
    captureDocument(ctx, read, lease) {
      const view = bound.get(ctx);
      return view ? host.captureDocument(view, read, lease) : null;
    },
  };
}

function accountOwner(input: AccountInputs, ports: OwnerPorts, requests: Requests, signedOut: Receipts, lease: Lease) {
  const confirming = new AsyncLocalStorage<Request>();
  const documents = new WeakMap<DocumentRegistration, DocumentRegistration>();
  const deletionRequests = new WeakSet<Request>();
  let pending: Request | undefined;
  let closing = false;
  const registration = (ctx: Request) => {
    const grant = requests.get(ctx);
    if (!grant) return null;
    const receipt = signedOut.committed.get(ctx);
    if (receipt) receipt();
    else grant.assertCurrent();
    return deletionRequests.has(ctx) ? documents.get(grant.registration) ?? retired() : grant.registration;
  };
  const commit = input.commitSignedOut;
  const runtime = createAccountRuntime({ ...input, nativeInstance: ports.instanceId, profileDir: ports.profileDir,
    registeredDocument: registration, signedOutDocument: registration, admission: ports.admission,
    profileHoldGeneration: ports.profileHoldGeneration, assertWritable: ports.assertWritable,
    commitSignedOut: commit && (account => {
      const req = confirming.getStore() ?? retired();
      const grant = requests.get(req) ?? retired();
      const original = grant.registration;
      const doc = documents.get(original) ?? retired();
      const connection = signedOut.connections.get(req) ?? retired();
      const finished = new AbortController();
      req.onReplyFinished!(() => {
        finished.abort();
        if (pending !== req) return;
        signedOut.committed.delete(req);
        pending = undefined;
        if (closing) runtime.close();
      });
      grant.assertBeforeCommit();
      commit(account);
      finished.signal.throwIfAborted();
      const deliver = () => {
        const owner = ports.readOwnerStamp();
        if (pending !== req || owner.dataOwnerId !== null || owner.ownerGeneration !== account.epoch + 1 ||
            ports.isOwnerBoundaryPending() || ports.admission() !== lease || req.caller !== 'local' ||
            req.nativeHostInstance !== ports.instanceId || req.callerDocument !== doc.document ||
            req.owner.dataOwnerId !== account.id || req.owner.ownerGeneration !== account.epoch ||
            documents.get(original) !== doc || doc.connection !== original.connection) retired();
        req.signal.throwIfAborted();
        connection.throwIfAborted();
        doc.signal.throwIfAborted();
        req.assertCallerAuthorized!();
        if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
        else lease.assertCurrent();
      };
      pending = req;
      signedOut.committed.set(req, deliver);
      deliver();
    }),
  });
  const retirement = input.deletion;
  const deletion = retirement && createDeletionReplyOwner({
    ...input, nativeInstance: ports.instanceId, profileDir: ports.profileDir, admission: ports.admission,
    profileHoldGeneration: ports.profileHoldGeneration, assertWritable: ports.assertWritable,
    store: retirement.store,
    registeredDocument(req) {
      const grant = requests.get(req) ?? retired();
      if (pending !== req) grant.assertCurrent();
      return documents.get(grant.registration) ?? null;
    },
    suspend(account) {
      const req = confirming.getStore() ?? retired();
      const grant = requests.get(req) ?? retired();
      grant.assertBeforeCommit();
      if (retirement.busy()) retired();
      const steps = retirement.suspend(account);
      return {
        async drain(check) {
          await steps.drain(check);
          check();
          await retirement.handoff();
          check();
        },
        restore: () => steps.restore(),
        detach() {
          grant.assertBeforeCommit();
          if (pending || steps.detach() !== undefined) retired();
          const off = onAppSessionCommitted(() => {
            off();
            const next = getActiveAppSession();
            if (next.mode !== 'signed-out' || next.dataOwnerId !== null || next.generation !== account.epoch + 1) return;
            pending = req;
            req.onReplyFinished!(() => {
              signedOut.committed.delete(req);
              pending = undefined;
              if (closing) deletion?.close();
              steps.finished();
            });
            steps.committed();
          });
          queueMicrotask(off);
        },
      };
    },
  }, createAccountDeletionCommit);
  async function confirm(req: Request, arg: unknown) {
    const connection = signedOut.connections.get(req) ?? retired();
    const result = await deletion!.confirm(req, arg);
    if (pending === req) {
      const deliver = () => {
        const owner = ports.readOwnerStamp();
        if (pending !== req || ports.admission() !== lease || ports.isOwnerBoundaryPending() ||
            owner.dataOwnerId !== null || owner.ownerGeneration !== req.owner.ownerGeneration + 1) retired();
        req.signal.throwIfAborted();
        connection.throwIfAborted();
        (lease.assertDeliveryCurrent ?? lease.assertCurrent).call(lease);
      };
      deliver();
      signedOut.committed.set(req, deliver);
    }
    return result;
  }
  return {
    invoke(channel: Parameters<typeof runtime.invoke>[0], args: readonly unknown[], req: Request) {
      if (channel === 'auth:account-deletion:request-challenge' || channel === confirmDeletion) {
        const grant = requests.get(req) ?? retired();
        const original = grant.registration;
        const signal = getHostDocumentLifetime(req);
        const prior = documents.get(original);
        if (prior && prior.signal !== signal) retired();
        if (!prior) documents.set(original, { ...original, signal });
        if (deletion) return channel === confirmDeletion
          ? confirming.run(req, () => confirm(req, args[0])) : deletion.requestChallenge(req);
        deletionRequests.add(req);
      }
      const invoke = () => runtime.invoke(channel, args, req);
      return channel === confirmDeletion ? confirming.run(req, invoke) : invoke();
    },
    close() {
      closing = true;
      if (!pending) deletion?.close();
      if (deletion || !pending) runtime.close();
    },
  };
}

function batchOne(input: BatchOnePorts, ports: OwnerPorts, lease: Lease, requests: Requests, signedOut: Receipts,
  roles: WeakMap<DocumentRegistration, WindowBinding>, verify: Check, lifetime: AbortSignal) {
  const profile = ports.profileDir;
  const release: Check[] = [];
  function once<T>(create: () => T, close?: (value: T) => void) {
    let original: T | undefined;
    return () => {
      verify();
      if (!original) {
        const value = create();
        if (close) release.push(() => close(value));
        original = value;
      }
      return original;
    };
  }
  const admission = () => { verify(); return lease; };
  const capture: SessionWriteRuntimePorts['captureDocument'] = (ctx, read, guard) => {
    const scope = requests.get(ctx);
    if (!scope || !guard) return null;
    const check = () => {
      scope.assertCurrent();
      const owner = read();
      if (owner?.dataOwnerId !== ctx.owner.dataOwnerId || owner.ownerGeneration !== ctx.owner.ownerGeneration) retired();
      guard.assertCurrent();
    };
    check();
    ctx.registerReplyCheck!(() => { try { check(); return true; } catch { return false; } });
    return { ...scope, assertCurrent: check };
  };
  const window = { profileDir: profile, admission, owner: ports.readOwnerStamp, assertWritable: ports.assertWritable,
    profileHoldGeneration: ports.profileHoldGeneration,
    localWindow(ctx: Request) {
      const grant = requests.get(ctx);
      return grant && { document: grant.registration, signal: grant.document.signal, assertCurrent: grant.document.assertCurrent } || null;
    } };
  const execution = { authority: ports, admission, documents: { capture }, realm: input.realm };
  const account = once(() => accountOwner(input.account!, ports, requests, signedOut, lease), x => x.close());
  const cloud = once(() => createWave4CredentialsSshBridge(createCloudSshRuntime({
    window, cloud: { ...input.cloud!, lifetime },
  })), x => x.dispose());
  let ssh: ReturnType<typeof createWave4CredentialsSshBridge> | undefined;
  const reuse = once(() => createPluginCredentialRuntime({ window, runtime: input.plugin! }));
  const icons = once(() => createIconRuntime({ ...input.icons, profile, current() {
    verify();
    const stamp = ports.readOwnerStamp();
    return { owner: stamp.dataOwnerId ?? retired(), ownerGeneration: stamp.ownerGeneration,
      holdGeneration: ports.profileHoldGeneration() };
  } }), x => x.close());
  const market = once(() => {
    const source = input.market!;
    return createHostMarketServiceOwner({
      ...source,
      get plugins() { verify(); return source.plugins; },
      get account() { return source.account; },
      get accountUser() { return source.accountUser; },
      get currentSessionToken() { return source.currentSessionToken; },
      get admission() { return source.admission; },
      get sessionControlAdmission() { return source.sessionControlAdmission; },
    });
  });
  const controls = new WeakMap<DocumentRegistration, ReturnType<typeof createSessionWriteRuntime>>();
  function forWindow(registration: DocumentRegistration) {
    let factory = controls.get(registration);
    if (!factory) {
      factory = createSessionWriteRuntime({
        ...input.sessions!, lease: admission, assertWritable: ports.assertWritable,
        holdGeneration: ports.profileHoldGeneration, captureDocument: capture,
        documentRole: id => id === registration.document ? roles.get(registration)?.role ?? null : null,
      });
      controls.set(registration, factory);
    }
    return factory;
  }
  const targets = new Map<string, DocumentRegistration>();
  const wallpaper = once(() => createWallpaperRuntime({ ...input.wallpaper!, profile, authority: ports, admission,
    progress(document, event) {
      const registration = targets.get(document) ?? retired();
      registration.signal.throwIfAborted();
      (roles.get(registration)?.progress ?? retired())(document, event);
    },
  }), x => { targets.clear(); x.close(); });
  const model = once(() => createModelExecutionRuntime({ ...input.models!, ...execution }), x => x.dispose());
  const bots = once(() => createBotCommitRuntime({ ...input.records!, ...execution }), x => x.dispose());

  function bind(area: ExternalArea, name: string, req: Request, grant: Wave4Scope): RequestOperation | null {
    const args = (payload: unknown): unknown[] => Array.isArray(payload) ? payload : payload === undefined ? [] : [payload];
    if (area === 'accountMarket') {
      const auth = isReceipt(name) ? name : lifecycle.find(key => key === name);
      if (auth && input.account) return value => account().invoke(auth, args(value), req);
      if (name === 'plugin-market:cached-server-icon' && input.icons?.partition)
        return value => icons().bind({ assertCurrent: grant.assertCurrent, registerReplyCheck: req.registerReplyCheck }, lease)[name](args(value)[0]);
      if (input.market && name === 'plugin-market:local-icons') return value => market().localIcons(req, args(value)[0]);
      if (input.market && name.startsWith('plugin-market:') && Object.hasOwn(market(), name)) {
        const handler = market()[name as keyof ReturnType<typeof market>];
        return value => Reflect.apply(handler, undefined, [req, ...args(value)]);
      }
    }
    if (area === 'plugins' && name === 'ghosts:reuse-account' && input.plugin) return value => {
      const [id, payload] = args(value);
      if (typeof id !== 'string') retired();
      return reuse()(req, id, payload);
    };
    if (area === 'cloudSsh') {
      const setting = cloudSettingsSessionChannels.find(key => key === name);
      if (setting && input.cloud) return value => cloud().handlers[setting](args(value), req);
      const action = sshCommands.find(key => key === name);
      if (action && input.ssh) return value => {
        if (!ssh) {
          const source = input.ssh!(req) ?? retired();
          ssh = createWave4CredentialsSshBridge(createCloudSshRuntime({ window, ssh: source }));
          release.push(ssh.dispose);
        }
        return ssh.handlers[action](args(value), req);
      };
    }
    if (area === 'wallpaper' && input.wallpaper) {
      const writer = () => wallpaper().capture({ ...req, signal: grant.signal, assertCallerAuthorized: grant.assertCurrent });
      function ensure(value: unknown, kind: 'image' | 'video') {
        const registration = grant.registration;
        const { document, signal } = registration;
        if (!roles.get(registration)?.progress) retired();
        const target = targets.get(document);
        if (target && target !== registration) retired();
        if (!target) {
          targets.set(document, registration);
          signal.addEventListener('abort', () => targets.delete(document), { once: true });
        }
        return writer().ensure(args(value)[0], kind);
      }
      switch (name) {
        case 'appearance-settings:ensure-wallpaper-image': return value => ensure(value, 'image');
        case 'appearance-settings:ensure-wallpaper-video': return value => ensure(value, 'video');
        case 'appearance-settings:remove-wallpaper': return () => writer().remove();
        case 'companion-wallpapers:set-patch':
        case 'companion-wallpapers:remove-wallpaper':
        case 'companion-wallpapers:reset':
        case 'companion-wallpapers:delete-entry':
          return value => writer().companion(name.slice('companion-wallpapers:'.length) as Parameters<ReturnType<typeof writer>['companion']>[0],
            args(value)[0], args(value)[1]);
      }
    }
    const command = models.find(key => key === name);
    if (area === 'models' && command && input.models) return value => model().forDocument(req).refresh(command, args(value)[0]);
    if (area === 'records' && input.records) {
      if (name === 'local-db:bots:projects:set') return async value => {
        const [id, project, linked] = args(value);
        if (typeof id !== 'string' || typeof project !== 'string' || typeof linked !== 'boolean') retired();
        const access = await bots().forDocument(req).projectAccess(id);
        return access.set(project, linked, grant.assertBeforeCommit);
      };
      if (name === 'maker:companion-cloud:set-sync') return value => {
        const [id, enabled, options] = args(value);
        if (typeof id !== 'string') retired();
        return bots().forDocument(req).setSync(id, enabled, options);
      };
    }
    if (area === 'sessionTools' && input.sessions) {
      const session = () => forWindow(grant.registration)(req);
      if (name === 'maker:apply-new-maker-worktree-branch-pref') return value => session().applyBranchPreference(args(value)[0]);
      if (name === 'maker:worker-permission-preference') return value => session().workerPermission(args(value)[0]);
      const queue = {
        'maker:input:cancel-usage-limit-wait': 'cancelUsageLimitWait', 'maker:input:clear-session': 'clearSession',
        'maker:input:compact': 'compactInput', 'maker:input:set-interaction-lock': 'setInteractionLock',
        'maker:input:set-edit-lock': 'setEditLock', 'maker:input:update-text': 'updateText', 'maker:input:update-content': 'updateContent',
      } as const;
      if (Object.hasOwn(queue, name)) return value => {
        const controls = session().queue();
        return Reflect.apply(controls[queue[name as keyof typeof queue]], controls, args(value));
      };
    }
    return null;
  }
  return Object.assign(bind, { close() { for (const close of release.reverse()) close(); } });
}

export function createWave4RuntimeOwners(ports: OwnerPorts) {
  const signedOut: Receipts = { committed: new WeakMap(), connections: new WeakMap() };
  let next = 0;
  let active: ReturnType<typeof attach> | undefined;
  let draining: Promise<void> | undefined;
  let media: Media | undefined;
  let anonymous = new WeakMap<Request, DocumentRegistration>();
  let roles = new WeakMap<DocumentRegistration, WindowBinding>();
  function attach(sources: Wave4OwnerSources | null, epoch: number, originalLease: Lease, originalOwner: Owner) {
    const life = new AbortController();
    const calls = new Set<Promise<unknown>>();
    const requests = new WeakMap<Request, Wave4Scope>();
    const documents = new WeakMap<DocumentRegistration, MediaDocument>();
    const verify = () => {
      life.signal.throwIfAborted();
      const owner = ports.readOwnerStamp();
      if (epoch !== next || (sources ? !sources.current() : owner.dataOwnerId !== null) || ports.isOwnerBoundaryPending() ||
          owner.dataOwnerId !== originalOwner.dataOwnerId || owner.ownerGeneration !== originalOwner.ownerGeneration ||
          ports.admission() !== originalLease) retired();
      if (typeof originalLease.assertDeliveryCurrent === 'function') originalLease.assertDeliveryCurrent();
      else originalLease.assertCurrent();
    };
    const deliveryLease = { assertCurrent: verify };
    let documentGeneration = 0;
    const im = sources && createOfficialAndTeammateRuntime(sources.im, verify);
    let inputs = sources?.batch;
    let batch: ReturnType<typeof batchOne> | undefined;
    let supplied = false;
    function registerOwnerPorts(owner: Owner, lease: Lease, extra: NativeSources) {
      verify();
      if (!inputs || supplied || batch || lease !== originalLease ||
          owner.dataOwnerId !== originalOwner.dataOwnerId || owner.ownerGeneration !== originalOwner.ownerGeneration) retired();
      const { models, account } = inputs;
      const discovery = Object.fromEntries(Object.entries(extra.discovery ?? {}).filter(([, value]) => value !== undefined));
      inputs = {
        ...inputs, icons: inputs.icons ?? extra.icons,
        account: account && { ...account, commitSignedOut: account.commitSignedOut ?? extra.commitSignedOut },
        models: models && { ...models, discovery: { ...models.discovery, ...discovery },
          onClaudeModels: extra.onClaudeModels ?? models.onClaudeModels },
      };
      supplied = true;
    }
    let receipts: Promise<ReturnType<typeof accountOwner>> | undefined;
    function scope(req: Request) {
      verify();
      if (getDeviceLinkInvokeContext() || req.caller !== 'local' || req.nativeHostInstance !== ports.instanceId || !req.callerDocument ||
          !req.assertCallerAuthorized || req.owner.dataOwnerId !== originalOwner.dataOwnerId ||
          req.owner.ownerGeneration !== originalOwner.ownerGeneration) return null;
      const existing = requests.get(req);
      if (existing) { existing.assertCurrent(); return existing; }
      const guest = !sources && anonymous.get(req);
      const captured = guest ? guestScope(req, guest, verify) : sources && ports.captureDocument(req, deliveryLease);
      if (!captured) return null;
      const registration = captured.registration;
      if (registration.document !== req.callerDocument || registration.owner.dataOwnerId !== originalOwner.dataOwnerId ||
          registration.owner.ownerGeneration !== originalOwner.ownerGeneration) return null;
      let doc = documents.get(registration);
      if (!doc) {
        const signal = AbortSignal.any([life.signal, registration.signal]);
        doc = { owner: originalOwner, documentId: registration.document, identity: registration,
          generation: ++documentGeneration, signal, assertCurrent() { signal.throwIfAborted(); verify(); } };
        documents.set(registration, doc);
      }
      const hold = ports.profileHoldGeneration();
      const signal = AbortSignal.any([captured.signal, life.signal]);
      const deliver = () => { signal.throwIfAborted(); verify(); captured.assertCurrent(); };
      const write = () => {
        deliver();
        ports.assertWritable();
        if (ports.profileHoldGeneration() !== hold) retired();
        originalLease.assertCurrent();
      };
      const result = { registration, document: doc, signal, assertCurrent: deliver, assertBeforeCommit: write };
      requests.set(req, result);
      return result;
    }
    const sessionLease = { profile: originalLease.profile, assertCurrent: verify };
    const worktree = ports.git;
    const review = sources && worktree && bindGitReviewWriteSource(() => ({
      sessionControl: { profile: originalLease.profile, current: () => sessionLease },
      heldReason() { originalLease.assertCurrent(); ports.assertWritable(); return ports.heldReason(); },
      holdGeneration: ports.profileHoldGeneration, readOwner: ports.readOwnerStamp,
      isOwnerBoundaryPending: ports.isOwnerBoundaryPending, getWorktree: worktree.getWorktree,
      isTurnRunning(id) {
        const maker = ports.maker();
        if (!maker) retired();
        return worktree.isTurnRunning(id) || maker.getSession(id)?.isTurnRunning() === true;
      },
    }));
    const terminate = createAgentTerminationExecutor<Request>({ profileDir: ports.profileDir,
      admission: ports.admission, captureDocument: req => scope(req)?.assertBeforeCommit ?? null });
    function capture(req: Request) {
      const grant = scope(req);
      if (!grant) return null;
      const run = async <T>(operation: () => T | Promise<T>, confirm = false) => {
        grant.assertBeforeCommit();
        const result = Promise.resolve().then(() => { grant.assertBeforeCommit(); return operation(); });
        calls.add(result);
        try {
          const value = await result;
          const receipt = confirm && signedOut.committed.get(req);
          if (receipt) receipt();
          else grant.assertCurrent();
          return value;
        } finally { calls.delete(result); }
      };
      const serviceReceipt = (current: () => boolean) => {
        const deliver = () => { grant.assertCurrent(); if (!current()) retired(); };
        req.registerReplyCheck!(() => { try { deliver(); return true; } catch { return false; } });
        return deliver;
      };
      const worker = (name: 'archive' | 'acknowledgeDone', payload: unknown) => {
        if (!sources) retired();
        const orca = ports.orca(), maker = ports.maker();
        if (!orca || !maker || orca.workerRolesOwnerId !== originalOwner.dataOwnerId) retired();
        const deliver = serviceReceipt(() => ports.orca() === orca && ports.maker() === maker);
        const write = () => { grant.assertBeforeCommit(); deliver(); };
        return run(async () => {
          const result = await createOrcaWorkerLifecycleCommands(orca.workerLifecyclePorts(write, deliver))[name](payload);
          deliver();
          return result;
        });
      };
      return {
        scope: grant,
        rotate: () => run(() => sources ? sources.rotate({ signal: grant.signal, assertBeforeCommit: grant.assertBeforeCommit }) : retired()),
        git: (channel: GitReviewSourceWrite, payload: unknown) => run(async () => {
          if (!review || !worktree || !Object.hasOwn(review.handlers, channel)) retired();
          const original = worktree.getWorktree(), maker = ports.maker();
          if (!maker || !original) retired();
          const deliver = serviceReceipt(() => ports.maker() === maker && worktree.getWorktree() === original);
          const result = await review.handlers[channel]([payload], { ...req, signal: grant.signal, assertCallerAuthorized: deliver });
          deliver();
          return result;
        }),
        terminate: (payload: unknown) => run(() => sources ? terminate(req, payload, grant.signal) : retired()),
        acknowledgeDone: (payload: unknown) => worker('acknowledgeDone', payload),
        archive: (payload: unknown) => worker('archive', payload),
        official: () => im?.official(grant) ?? null,
        teammate: () => im?.teammate(grant) ?? null,
        captureMedia() {
          grant.assertCurrent();
          if (!sources || !media) return null;
          media.enrollDocument(grant.document);
          return media.capture(req);
        },
        operation(area: ExternalArea, name: string) {
          grant.assertCurrent();
          if (!sources) {
            const open = ports.signedOut;
            if (!open || area !== 'accountMarket' || !isReceipt(name)) return null;
            return () => run(async () => {
              receipts ??= open().then(input => {
                verify();
                return accountOwner(input, ports, requests, signedOut, originalLease);
              }).catch(error => { receipts = undefined; throw error; });
              const account = await receipts;
              grant.assertBeforeCommit();
              return account.invoke(name, [], req);
            });
          }
          if (inputs) {
            batch ??= batchOne(inputs, ports, originalLease, requests, signedOut, roles, verify, life.signal);
            const invoke = batch(area, name, req, grant);
            if (invoke) return (payload: unknown) => run(() => invoke(payload), area === 'accountMarket' && name === confirmDeletion);
          }
          const factory = sources.extensions?.[area];
          const op = factory?.(name, req, grant);
          return op && ((payload: unknown) => run(() => {
            if (sources.extensions?.[area] !== factory) retired();
            return op(payload);
          }));
        },
      };
    }
    return { capture, registerOwnerPorts, async close() {
      life.abort();
      const results = await Promise.allSettled([review?.drain(), im?.close(), ...calls]);
      batch?.close();
      (await receipts?.catch(() => undefined))?.close();
      for (const result of results.slice(0, 2)) if (result.status === 'rejected') throw result.reason;
    } };
  }
  function retire() {
    ++next;
    anonymous = new WeakMap();
    roles = new WeakMap();
    const prior = active;
    active = undefined;
    if (prior) {
      const closing = prior.close();
      draining = closing;
      void closing.then(() => { if (draining === closing) draining = undefined; }, () => {});
    }
    return draining ?? Promise.resolve();
  }
  return {
    bindConfirmations: (host: Confirmations) => confirmationDocuments(host, signedOut),
    async beginStartup() {
      const closing = retire();
      const epoch = next;
      await closing;
      return (sources: Wave4OwnerSources) => {
        if (epoch !== next || active) return;
        const lease = ports.admission();
        if (!lease) return;
        if (lease.profile !== realpathSync.native(ports.profileDir)) retired();
        const owner = ports.readOwnerStamp();
        if (!owner.dataOwnerId) return;
        active = attach(sources, epoch, lease, { ...owner });
      };
    },
    registerOwnerPorts(owner: Owner, lease: Lease, extra: NativeSources) {
      if (!active) retired();
      active.registerOwnerPorts(owner, lease, extra);
    },
    registerSessionWindow(registration: DocumentRegistration, binding: WindowBinding) {
      const owner = ports.readOwnerStamp();
      if (!active || !owner.dataOwnerId || owner.dataOwnerId !== registration.owner.dataOwnerId ||
          owner.ownerGeneration !== registration.owner.ownerGeneration || !registration.connection ||
          registration.signal.aborted || roles.has(registration)) retired();
      roles.set(registration, Object.freeze({ ...binding }));
    },
    bindSignedOutRequest(req: Request, registration: DocumentRegistration) {
      const owner = ports.readOwnerStamp();
      if (!ports.signedOut || owner.dataOwnerId !== null || registration.owner.dataOwnerId !== null ||
          owner.ownerGeneration !== registration.owner.ownerGeneration || req.owner.ownerGeneration !== owner.ownerGeneration ||
          req.owner.dataOwnerId !== null || req.caller !== 'local' || req.nativeHostInstance !== ports.instanceId ||
          typeof registration.connection !== 'symbol' || registration.signal.aborted || !registration.document || req.signal.aborted ||
          req.callerDocument !== registration.document || anonymous.has(req) || draining || ports.isOwnerBoundaryPending()) retired();
      const lease = ports.admission();
      if (!lease || lease.profile !== realpathSync.native(ports.profileDir)) retired();
      anonymous.set(req, registration);
      active ??= attach(null, ++next, lease, { ...owner });
    },
    capture(req: Request) { return active?.capture(req) ?? null; },
    registerMedia(profile: string, original: Media) {
      if (profile !== ports.profileDir || (media && original !== media)) retired();
      media = original;
    },
    retire,
  };
}
