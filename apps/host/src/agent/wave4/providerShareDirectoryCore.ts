import { addAbortListener } from 'node:events';
import type { DeviceLinkClientOptions } from '@cindy/device-link';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import type { createHostDeviceLink } from '../../device-link.js';
import type { ProviderDirectoryServices, ReceivedShareHostSession } from './receivedCatalogCore.js';

export type ProviderShareDirectoryRealm = 'cn' | 'global';

export type ProviderShareDirectoryTransportLink = Pick<
  ReturnType<typeof createHostDeviceLink>,
  'adaptReceivedPeerCatalog' | 'createReceivedCatalogInvoke' | 'getSelfDeviceId' | 'state'
>;

export type ProviderShareDirectoryLink = ProviderShareDirectoryTransportLink & Pick<
  ReturnType<typeof createHostDeviceLink>,
  'invokeRemoteWorker'
>;

export interface ProviderShareDirectoryDomain {
  session(): ReceivedShareHostSession | null | undefined;
}

export interface ProviderShareDirectorySessionFactoryInput {
  readonly services: ProviderDirectoryServices;
  link(): ProviderShareDirectoryTransportLink | null;
  readonly realm: ProviderShareDirectoryRealm;
  readonly peerSocket?: DeviceLinkClientOptions['createWebSocket'];
  session(): ReceivedShareHostSession | null | undefined;
  passportId?(): string | null | undefined;
  isCurrent?(): boolean;
  isHeld?(): boolean;
}

export interface ProviderShareDirectorySessionInstance {
  readonly providerDirectory: {
    readonly services: ProviderDirectoryServices;
    link(): ProviderShareDirectoryTransportLink | null;
    readonly realm: ProviderShareDirectoryRealm;
    readonly peerSocket?: DeviceLinkClientOptions['createWebSocket'];
    readonly shareSession: () => ReceivedShareHostSession | null;
  };
  readonly directory: {
    providerDirectory(
      args: readonly unknown[],
      caller: HostIpcHandlerContext,
    ): Promise<{ ready: boolean; shares: unknown[] }>;
  };
  readonly shareSession: () => ReceivedShareHostSession | null;
  active(): boolean;
  close(): void;
  readRemoteContextWindowCatalog(
    link: Pick<ProviderShareDirectoryLink, 'invokeRemoteWorker'>,
    deviceId: string,
  ): Promise<unknown>;
}

export interface ProviderShareDirectoryOwnerInput {
  readonly realm: ProviderShareDirectoryRealm;
  link(): ProviderShareDirectoryLink | null;
  domain(): ProviderShareDirectoryDomain | null | undefined;
  readonly peerSocket?: DeviceLinkClientOptions['createWebSocket'];
  passportId?(): string | null | undefined;
  isCurrent?(): boolean;
  isHeld?(): boolean;
}

export interface ProviderShareDirectoryCoreDeps<
  TDirectoryResult extends { ready: boolean; shares: unknown[] },
  TContextCatalog,
> {
  readonly services: ProviderDirectoryServices;
  readonly peerSocket?: DeviceLinkClientOptions['createWebSocket'];
  createSessionDirectory(input: ProviderShareDirectorySessionFactoryInput): Omit<
    ProviderShareDirectorySessionInstance,
    'directory' | 'readRemoteContextWindowCatalog'
  > & {
    readonly directory: {
      providerDirectory(args: readonly unknown[], caller: HostIpcHandlerContext): Promise<TDirectoryResult>;
    };
    readRemoteContextWindowCatalog(
      link: Pick<ProviderShareDirectoryLink, 'invokeRemoteWorker'>,
      deviceId: string,
    ): Promise<TContextCatalog>;
  };
  assertLocalWindow(caller: HostIpcHandlerContext): void;
  validateArgs(args: readonly unknown[]): unknown;
  isShareDevice(deviceId: string): boolean;
  emptyDirectoryResult(): TDirectoryResult;
  unavailableError(): Error;
  permissionError(message: string): Error;
  closedError(): Error;
}

function normalizeNonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function safeBoolean(fn: (() => boolean) | undefined, fallback: boolean): boolean {
  if (!fn) return fallback;
  try {
    return Boolean(fn());
  } catch {
    return !fallback;
  }
}

function raceWithAbort<T>(work: Promise<T>, signal: AbortSignal, createError: () => Error): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => undefined);
    return Promise.reject(createError());
  }
  const aborted = Promise.withResolvers<never>();
  const subscription = addAbortListener(signal, () => {
    aborted.reject(createError());
  });
  void work.catch(() => undefined);
  return Promise.race([work, aborted.promise]).finally(() => {
    subscription[Symbol.dispose]();
  });
}

export function createProviderShareDirectoryCore<
  TDirectoryResult extends { ready: boolean; shares: unknown[] },
  TContextCatalog,
>(deps: ProviderShareDirectoryCoreDeps<TDirectoryResult, TContextCatalog>) {
  type SessionInstance = ReturnType<typeof deps.createSessionDirectory>;
  interface OwnerBinding {
    readonly generation: number;
    readonly realm: ProviderShareDirectoryRealm;
    readonly abort: AbortController;
    retired: boolean;
    pinnedUserId: string | null;
    pinnedPassport: string | null;
    readonly combo: SessionInstance;
    readLink(): ProviderShareDirectoryLink | null;
    isUsable(): boolean;
    isHeld(): boolean;
    retire(): void;
  }

  let closed = false;
  let nextGeneration = 0;
  let activeOwner: OwnerBinding | null = null;

  const isBindingCurrent = (binding: OwnerBinding | undefined): binding is OwnerBinding =>
    Boolean(binding) && !closed && !binding!.retired && activeOwner === binding;

  function readHoldGeneration(): number | null {
    try {
      const value = deps.services.taskWriteAdmission.profileHoldGeneration();
      return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
    } catch {
      return null;
    }
  }

  function retireOwnerBinding(binding: OwnerBinding): void {
    if (binding.retired) return;
    binding.retired = true;
    if (activeOwner === binding) activeOwner = null;
    binding.abort.abort();
    binding.combo.close();
  }

  function retireOwner(): void {
    if (activeOwner) retireOwnerBinding(activeOwner);
  }

  function close(): void {
    if (closed) return;
    closed = true;
    retireOwner();
  }

  function openOwner(input: ProviderShareDirectoryOwnerInput) {
    if (closed) throw deps.closedError();
    retireOwner();

    const generation = ++nextGeneration;
    const abort = new AbortController();
    let binding: OwnerBinding | undefined;

    const identityStable = (): boolean => {
      if (!binding) return false;
      try {
        const user = deps.services.accountUser;
        const userId = normalizeNonEmpty(user?.id);
        if (userId === null) return false;
        if (binding.pinnedUserId === null) {
          binding.pinnedUserId = userId;
        } else if (userId !== binding.pinnedUserId) {
          return false;
        }
        const outerPassport = normalizeNonEmpty(user?.passportId);
        const overridePassport = input.passportId ? normalizeNonEmpty(input.passportId()) : null;
        if (outerPassport !== null && overridePassport !== null && outerPassport !== overridePassport) {
          return false;
        }
        const resolvedPassport = overridePassport ?? outerPassport;
        if (binding.pinnedPassport === null) {
          if (resolvedPassport !== null) binding.pinnedPassport = resolvedPassport;
        } else if (resolvedPassport !== binding.pinnedPassport) {
          return false;
        }
        return true;
      } catch {
        return false;
      }
    };

    const isUsable = (): boolean => {
      if (!isBindingCurrent(binding)) return false;
      try {
        const account = deps.services.account;
        if (!account?.authenticated || account.realm !== input.realm) return false;
      } catch {
        return false;
      }
      if (!identityStable()) return false;
      return safeBoolean(input.isCurrent, true);
    };

    const isHeld = (): boolean => {
      if (!isBindingCurrent(binding)) return true;
      try {
        if (deps.services.hostWriteRefusal()) return true;
      } catch {
        return true;
      }
      return safeBoolean(input.isHeld, false);
    };

    const readLink = (): ProviderShareDirectoryLink | null => {
      if (!isUsable()) return null;
      try {
        return input.link() ?? null;
      } catch {
        return null;
      }
    };

    const readPassport = (): string | null | undefined => {
      if (!isUsable()) throw deps.permissionError('Provider catalog session changed');
      return input.passportId ? input.passportId() : deps.services.accountUser?.passportId;
    };

    let initialUserId: string | null = null;
    let initialPassport: string | null = null;
    try {
      const user = deps.services.accountUser;
      initialUserId = normalizeNonEmpty(user?.id);
      if (initialUserId !== null && !input.passportId) {
        initialPassport = normalizeNonEmpty(user?.passportId);
      }
    } catch {
      initialUserId = null;
      initialPassport = null;
    }

    const ownerServices: ProviderDirectoryServices = {
      get account() { return deps.services.account; },
      get accountUser() { return deps.services.accountUser; },
      get currentDeviceId() { return deps.services.currentDeviceId; },
      get profileDir() { return deps.services.profileDir; },
      get sessionControlAdmission() { return deps.services.sessionControlAdmission; },
      get taskWriteAdmission() { return deps.services.taskWriteAdmission; },
      async serverApi(route, options) {
        if (!isUsable() || isHeld()) {
          throw deps.permissionError('Provider catalog session changed');
        }
        const signal = options?.signal
          ? AbortSignal.any([options.signal, abort.signal])
          : abort.signal;
        const innerBeforeDispatch = options?.beforeDispatch;
        return deps.services.serverApi(route, {
          ...options,
          signal,
          beforeDispatch() {
            if (!isUsable() || isHeld()) {
              throw deps.permissionError('Provider catalog session changed');
            }
            innerBeforeDispatch?.();
          },
        });
      },
      hostWriteRefusal() {
        if (!isBindingCurrent(binding)) return 'directory-retired';
        if (!isUsable()) return 'directory-unusable';
        try {
          const outer = deps.services.hostWriteRefusal();
          if (outer) return outer;
        } catch {
          return 'directory-held';
        }
        return safeBoolean(input.isHeld, false) ? 'profile-hold' : null;
      },
      captureDocument(caller) {
        if (!isUsable() || isHeld()) return null;
        const scope = deps.services.captureDocument(caller);
        if (!scope) return null;
        return {
          ...scope,
          signal: AbortSignal.any([scope.signal, abort.signal]),
          assertCurrent() {
            if (!isUsable() || isHeld()) {
              throw deps.permissionError('Provider catalog session changed');
            }
            scope.assertCurrent();
          },
        };
      },
    };

    const peerSocket = input.peerSocket ?? deps.peerSocket;
    const combo = deps.createSessionDirectory({
      services: ownerServices,
      link: readLink,
      realm: input.realm,
      ...(peerSocket ? { peerSocket } : {}),
      session: () => {
        if (!isUsable()) return null;
        try {
          return input.domain()?.session() ?? null;
        } catch {
          return null;
        }
      },
      passportId: readPassport,
      isCurrent: isUsable,
      isHeld,
    });

    const created: OwnerBinding = {
      generation,
      realm: input.realm,
      abort,
      retired: false,
      pinnedUserId: initialUserId,
      pinnedPassport: initialPassport,
      combo,
      readLink,
      isUsable,
      isHeld,
      retire: () => retireOwnerBinding(created),
    };
    binding = created;
    activeOwner = created;

    return {
      generation,
      realm: input.realm,
      providerDirectory: combo.providerDirectory,
      shareSession: combo.shareSession,
      active: () => isUsable() && combo.active(),
      retire: created.retire,
    };
  }

  const directory = {
    async providerDirectory(
      args: readonly unknown[],
      caller: HostIpcHandlerContext,
    ): Promise<TDirectoryResult> {
      deps.assertLocalWindow(caller);
      if (!caller.registerReplyCheck) {
        throw deps.permissionError('Missing catalog document');
      }
      const owner = activeOwner;
      if (closed || !owner || !isBindingCurrent(owner)) {
        const scope = deps.services.captureDocument(caller);
        if (!scope) {
          throw deps.permissionError('Missing catalog document');
        }
        deps.validateArgs(args);
        return deps.emptyDirectoryResult();
      }
      deps.validateArgs(args);
      const holdGeneration = readHoldGeneration();
      if (holdGeneration === null || !owner.isUsable() || owner.isHeld()) {
        throw deps.permissionError('Provider catalog session changed');
      }
      const stillValid = () =>
        isBindingCurrent(owner)
        && owner.isUsable()
        && !owner.isHeld()
        && readHoldGeneration() === holdGeneration;
      caller.registerReplyCheck(stillValid);
      const result = await owner.combo.directory.providerDirectory(args, caller);
      if (!stillValid()) {
        throw deps.permissionError('Provider catalog session changed');
      }
      return result;
    },
  };

  async function readRemoteContextWindowCatalog(
    deviceId: string,
    explicitLink?: Pick<ProviderShareDirectoryLink, 'invokeRemoteWorker'> | null,
  ): Promise<TContextCatalog> {
    const shareTarget = deps.isShareDevice(deviceId);
    const makeClosedError = () =>
      shareTarget ? deps.unavailableError() : deps.permissionError('Provider catalog session changed');
    const failClosed = (): never => {
      throw makeClosedError();
    };
    const owner = activeOwner;
    const holdGeneration = readHoldGeneration();
    if (
      closed
      || !owner
      || holdGeneration === null
      || !isBindingCurrent(owner)
      || !owner.isUsable()
      || owner.isHeld()
    ) {
      failClosed();
    }
    const active = owner as OwnerBinding;
    const currentLink = active.readLink();
    if (!currentLink) failClosed();
    if (explicitLink !== undefined && explicitLink !== currentLink) failClosed();
    const stillValid = () =>
      isBindingCurrent(active)
      && active.isUsable()
      && !active.isHeld()
      && readHoldGeneration() === holdGeneration
      && active.readLink() === currentLink;
    const targetLink = (explicitLink ?? currentLink) as Pick<ProviderShareDirectoryLink, 'invokeRemoteWorker'>;
    let result: TContextCatalog;
    try {
      result = await raceWithAbort(
        active.combo.readRemoteContextWindowCatalog(targetLink, deviceId),
        active.abort.signal,
        makeClosedError,
      );
    } catch (error) {
      if (!stillValid()) failClosed();
      throw error;
    }
    if (!stillValid()) failClosed();
    return result;
  }

  return {
    directory,
    openOwner,
    retireOwner,
    close,
    active: () => Boolean(activeOwner && isBindingCurrent(activeOwner) && activeOwner.isUsable() && activeOwner.combo.active()),
    activeRealm: (): ProviderShareDirectoryRealm | null =>
      activeOwner && isBindingCurrent(activeOwner) ? activeOwner.realm : null,
    shareSession: (): ReceivedShareHostSession | null =>
      activeOwner && isBindingCurrent(activeOwner) ? activeOwner.combo.shareSession() : null,
    readRemoteContextWindowCatalog,
    lifecycle: {
      async retire() {
        retireOwner();
      },
      async close() {
        close();
      },
    },
  };
}

export type ProviderShareDirectoryCore<
  TDirectoryResult extends { ready: boolean; shares: unknown[] },
  TContextCatalog,
> = ReturnType<typeof createProviderShareDirectoryCore<TDirectoryResult, TContextCatalog>>;
