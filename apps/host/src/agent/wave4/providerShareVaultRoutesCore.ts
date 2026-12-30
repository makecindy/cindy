import { isAsyncFunction } from 'node:util/types';
import type { ProviderShareApi } from '@cindy/device-link';
import type { AgentNetSharingRoute } from '../../../../desktop/src/main/device-link/agentNetSharing.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { sharingVaultFiles } from '../../../../desktop/src/main/device-link/agentNetSharingVaultCore.js';
import { providerShareSource } from '../../../../desktop/src/main/device-link/providerShareSourceCore.js';
import type { ProviderShareAliasCategory, ProviderShareAliasPorts } from '../../../../desktop/src/main/device-link/providerShareAliasApiCore.js';
import {
  createHostAgentNetShareRoutes, sameAgentNetShareOrigin,
  type HostAgentNetShareRoutesInput, type HostProviderShareAliasExtras,
} from './agentNetShareRoutesCore.js';
import { createVaultOwnerPost, type ShareVaultAliasPendingError } from './providerShareVaultReceiptCore.js';
import { ownedShareLists } from './providerShareListMergeCore.js';
import { guardedVaultCodec, type ShareVaultSession, type VaultCheck, type ShareWriteView } from './providerShareVaultCore.js';

export interface ShareVaultRoutes {
  check: VaultCheck;
  guest: {
    allowLegacy(): boolean;
    routes(check: VaultCheck): Pick<ReturnType<typeof createHostAgentNetShareRoutes>, 'invitationRoute' | 'providerShareAliasPorts' | 'request'>;
    forgetMember: NonNullable<HostProviderShareAliasExtras['forgetMember']>;
  };
  agentNet: Pick<ProviderShareAliasPorts, 'active' | 'allowsLegacy' | 'selectedRoute' | 'alias' | 'route'>;
  link: {
    aliasPorts(check: VaultCheck, onPending?: (error: ShareVaultAliasPendingError) => void): ProviderShareAliasPorts;
    linkFor(route: AgentNetSharingRoute, invitation: string): string;
  };
}

export interface VaultRouteSources {
  captureRead(): VaultCheck;
  network: HostAgentNetShareRoutesInput['network'];
  legacy(beforeDispatch: VaultCheck): ProviderShareApi;
  extras: HostProviderShareAliasExtras;
}

const categories: ProviderShareAliasCategory[] = ['members', 'requests', 'invitations'];
const kind = 'provider-share';

function conflict(): never {
  throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
}

function checkAliases(routes: AgentNetSharingRoute[]) {
  for (const category of categories) {
    const index = new Map<string, string>();
    for (const route of routes) {
      for (const alias of route.aliases?.[category] ?? []) {
        const prior = index.get(alias);
        if (prior && prior !== route.resourceId) conflict();
        index.set(alias, route.resourceId);
      }
    }
  }
}

function openRoutes(session: ShareVaultSession, profile: string, files: readonly string[], sources: VaultRouteSources, check: VaultCheck, settlement: VaultCheck) {
  const { owner, device } = session;
  const { network } = sources;
  const pinned = files.map(file => sharingVaultFiles.read(profile, file));
  let publishing: string | undefined;
  const matches = () => {
    for (const [index, file] of files.entries()) {
      const cipher = sharingVaultFiles.read(profile, file);
      if (cipher === pinned[index]) continue;
      if (cipher !== publishing) throw new Error('AGENT_NET_SHARING_ROUTE_CHANGED');
      pinned[index] = cipher;
      publishing = undefined;
    }
  };


  function open(extra?: VaultCheck) {
    const current = () => {
      extra?.();
      check();
    };
    const guard = () => { current(); matches(); };
    return openChecked(guard);
  }

  function openChecked(guard: VaultCheck) {
    guard();
    const checkedCodec = guardedVaultCodec(session.codec, guard);
    const codec = {
      decrypt: checkedCodec.decrypt,
      encrypt(plain: string) {
        publishing = checkedCodec.encrypt(plain);
        return publishing;
      },
    };
    const core = createHostAgentNetShareRoutes({ profile, owner, device, network, codec, check: guard });
    checkAliases(core.routes(kind));
    guard();
    return core;
  }

  function checked<T>(extra: VaultCheck | undefined, action: () => T) {
    extra?.();
    check();
    matches();
    return action();
  }

  function aliases(legacy: ProviderShareApi, extras: HostProviderShareAliasExtras, extra: VaultCheck): ProviderShareAliasPorts {
    function fresh() {
      const core = open(extra);
      return core.providerShareAliasPorts(legacy, extras);
    }
    const base = fresh();
    const use = <T>(action: () => T) => checked(extra, action);
    function save<T>(target: AgentNetSharingRoute, change: (ports: ProviderShareAliasPorts) => T): T {
      if (target.kind !== kind) conflict();
      const ports = fresh();
      const prior = ports.route(target.resourceId);
      if (prior && !sameAgentNetShareOrigin(prior, target)) conflict();
      if (target.aliases) {
        for (const category of categories) {
          for (const id of target.aliases[category] ?? []) {
            const known = ports.alias(category, id);
            if (known && known.resourceId !== target.resourceId) conflict();
          }
        }
      }
      try {
        const value = change(ports);
        matches();
        return value;
      } finally { publishing = undefined; }
    }
    function scope() {
      const previous = use(base.captureScope);
      return { isCurrent() {
        try { return use(() => previous.isCurrent()); } catch { return false; }
      } };
    }
    return {
      legacy,
      scoped: route => fresh().scoped(route),
      active: () => use(base.active),
      allowsLegacy: () => use(base.allowsLegacy),
      selectedRoute: () => use(base.selectedRoute),
      alias: (category, id) => fresh().alias(category, id),
      route: id => fresh().route(id),
      rememberService: target => save(target, ports => ports.rememberService(target)),
      rememberHost: (id, route) => save({ ...route, resourceId: id }, ports => ports.rememberHost(id, route)),
      rememberAliases: (target, next) => save(target, ports => {
        for (const category of categories) {
          for (const id of next[category] ?? []) {
            const prior = ports.alias(category, id);
            if (prior && prior.resourceId !== target.resourceId) conflict();
          }
        }
        ports.rememberAliases(target, next);
      }),
      rememberGuest: (target, member) => save(target, ports => ports.rememberGuest(target, member)),
      retireGuest: id => {
        const target = fresh().route(id);
        if (target) save(target, ports => ports.retireGuest(id));
      },
      forgetMember: (id, route) => use(() => base.forgetMember(id, route)),
      captureMemberCommit: (id, route) => {
        const commit = use(() => base.captureMemberCommit(id, route));
        return status => use(() => commit(status));
      },
      identityCard: async (purpose, nonce) => {
        const card = await use(() => base.identityCard(purpose, nonce));
        return use(() => card);
      },
      deviceId: () => use(base.deviceId),
      sha256Hex: base.sha256Hex,
      captureScope: scope,
    };
  }

  const guarded = () => checked(undefined, () => undefined);
  const selectedRoute = () => checked(undefined, () => {
    const service = network.service();
    return service && { ...service, kind: 'provider-share' as const, resourceId: 'pending-resource' };
  });
  const ports: ShareVaultRoutes = {
    check: guarded,
    guest: {
      allowLegacy: () => checked(undefined, () => network.allowLegacy()),
      forgetMember: (id, route) => checked(undefined, () => sources.extras.forgetMember?.(id, route)),
      routes: extra => ({
        invitationRoute: (link, resource) => open(extra).invitationRoute(link, resource),
        providerShareAliasPorts: (legacy, extras) => aliases(legacy, extras, extra),
        request: (target, path, options, beforeSend) => open(extra).request(target, path, options, beforeSend),
      }),
    },
    agentNet: {
      active: () => checked(undefined, () => network.encryptedActive()),
      allowsLegacy: () => checked(undefined, () => network.allowLegacy()),
      selectedRoute,
      alias: (category, id) => open().alias(kind, category, id),
      route: id => open().route(kind, id),
    },
    link: {
      aliasPorts: (extra, onPending) => {
        const { realm, serverRoot } = network;
        const source = () => {
          if (sources.network !== network || network.realm !== realm || network.serverRoot !== serverRoot) conflict();
        };
        const before = () => { extra(); source(); guarded(); };
        before();
        const wrap = createVaultOwnerPost({
          before, open: openChecked, service: () => network.service(), extras: sources.extras, onPending,
          settlement() {
            settlement();
            source();
            matches();
          },
        });
        const legacy = sources.legacy(() => {
          before();
          if (!network.allowLegacy()) conflict();
        });
        return wrap(aliases(legacy, sources.extras, extra));
      },
      linkFor: (target, invitation) => open().linkFor(target, invitation),
    },
  };
  function change<T>(fn: (writes: RouteChanges) => T) {
    if (isAsyncFunction(fn)) throw new Error('SHARE_VAULT_SYNCHRONOUS_CHANGE_REQUIRED');
    let active = true;
    const fresh = () => open(() => { if (!active) conflict(); });
    function save<R>(work: (core: Core) => R) {
      try {
        const value = work(fresh());
        guarded();
        return value;
      } finally { publishing = undefined; }
    }
    function write(core: Core, target: Route, member?: string) {
      if (target.kind !== kind) conflict();
      const prior = core.route(kind, target.resourceId);
      if (prior && !sameAgentNetShareOrigin(prior, target)) conflict();
      checkAliases([...core.routes(kind).filter(route => route.resourceId !== target.resourceId), target]);
      return member ? core.rememberGuest(target, member) : core.remember(target);
    }
    try {
      const result = fn({
        known: () => fresh().routes(kind),
        persistSeed: version => save(core => core.persistSeed(version)),
        rememberHost: (resourceId, origin) => save(core => {
          if (origin.guest || origin.memberId || origin.seed || origin.hostDeviceId !== device) conflict();
          return write(core, { ...origin, resourceId, guest: undefined });
        }),
        rememberGuest: (route, member) => save(core => {
          if (!member) conflict();
          return write(core, route, member);
        }),
        rememberAliases: (target, aliases) => save(core => {
          const prior = core.route(kind, target.resourceId) ?? conflict();
          if (target.kind !== kind || !sameAgentNetShareOrigin(prior, target) || prior.memberId !== target.memberId) conflict();
          const next = aliases(structuredClone(prior));
          write(core, { ...prior, aliases: { ...prior.aliases, ...next } });
        }),
        retireGuest: (id, expected) => save(core => {
          const prior = core.route(kind, id);
          if (prior && expected && (!sameAgentNetShareOrigin(prior, expected) || prior.memberId !== expected.memberId)) conflict();
          core.retireGuest(kind, id);
        }),
      });
      if (result && typeof (result as { then?: unknown }).then === 'function') {
        void Promise.resolve(result).catch(() => undefined);
        throw new Error('SHARE_VAULT_SYNCHRONOUS_CHANGE_REQUIRED');
      }
      guarded();
      return result;
    } finally { active = false; }
  }
  open();
  return { ports, change };
}

type Core = ReturnType<typeof createHostAgentNetShareRoutes>;
type Route = AgentNetSharingRoute;
type Paths = readonly [string, string];
interface RouteChanges {
  known(): readonly Route[];
  persistSeed(version: Route['v']): void;
  rememberHost(id: string, origin: Route): Route;
  rememberGuest(route: Route, member: string): Route;
  rememberAliases(route: Route, aliases: (latest: Route) => NonNullable<Route['aliases']>): void;
  retireGuest(id: string, expected?: Route): void;
}

function filesFor({ profile, owner }: HostAgentNetShareRoutesInput): Paths {
  const path = (v: number) => ownerScopedPath(profile, owner, 'device-link-relay', 'agent-net', 'sharing-v' + v + '.enc');
  return [path(2), path(3)];
}

export function createVaultRouteReader(input: HostAgentNetShareRoutesInput, paths = filesFor(input), strict = false) {
  const { profile, network, check, device } = input;
  function read<T>(decide: (core: Core) => T): T {
    check();
    const pinned = paths.map(file => sharingVaultFiles.read(profile, file));
    const pending = new Set(pinned.filter(cipher => cipher !== null));
    const codec = guardedVaultCodec(input.codec, check);
    const core = createHostAgentNetShareRoutes({
      ...input, codec: {
        encrypt: conflict,
        decrypt(cipher) {
          if (!pending.delete(cipher)) throw new Error('AGENT_NET_SHARING_ROUTE_CHANGED');
          return codec.decrypt(cipher);
        },
      },
    });
    const routes = core.routes(kind);
    if (pending.size) throw new Error('AGENT_NET_SHARING_ROUTE_CHANGED');
    checkAliases(routes);
    check();
    const result = decide(core);
    check();
    for (const [index, file] of paths.entries()) {
      if (sharingVaultFiles.read(profile, file) !== pinned[index]) throw new Error('AGENT_NET_SHARING_ROUTE_CHANGED');
    }
    check();
    return result;
  }

  function metadata<T>(value: () => T) {
    if (strict) return read(value);
    check();
    const result = value();
    check();
    return result;
  }
  const request: Core['request'] = async (target, path, options, beforeSend) => {
    const route = structuredClone(target);
    const core = read(core => {
      if (route.kind !== kind) conflict();
      if (!core.seedPersisted(route.v)) throw new Error('AGENT_NET_SHARING_SEED_REQUIRED');
      return core;
    });
    try { return await core.request(route, path, options, beforeSend); }
    finally { check(); }
  };
  return Object.freeze({
    device: () => metadata(() => device),
    selected: () => metadata(() => {
      const service = network.service();
      return service && { ...service, kind: 'provider-share' as const, resourceId: 'pending-resource' };
    }),
    active: () => metadata(() => network.encryptedActive()),
    allowsLegacy: () => metadata(() => network.allowLegacy() === true),
    seedPersisted: (version: Route['v']) => read(core => core.seedPersisted(version)),
    known: () => read(core => core.routes(kind)),
    services: () => read(core => core.services()),
    hosts: (route: Route) => read(core => !!core.pinnedMember(route)),
    route: (resource: Route['kind'], id: string) => read(core => resource === kind ? core.route(kind, id) : conflict()),
    pinnedMember: (route: Route) => read(core => core.pinnedMember(route)),
    request,
  });
}

function reader(session: ShareVaultSession, profile: string, paths: Paths, { network, captureRead }: VaultRouteSources,
  captureProfile: () => VaultCheck, caller: VaultCheck, strict = false) {
  session.current();
  const profileCurrent = captureProfile();
  const boundary = captureRead();
  const current = () => { caller(); boundary(); profileCurrent(); session.current(); };
  current();
  const grant = strict ? session.capture(current) : null;
  return createVaultRouteReader({
    profile, owner: session.owner, device: session.device, network, codec: session.codec,
    check() { current(); grant?.check(); },
  }, paths, strict);
}

export function createVaultRouteView(
  session: ShareVaultSession, profile: string, paths: Paths, sources: VaultRouteSources,
  captureProfile: () => VaultCheck,
) {
  const open = () => reader(session, profile, paths, sources, captureProfile, () => {}, true);
  return Object.freeze({
    allowsLegacy: () => open().allowsLegacy(),
    route(shareId: string): true | null {
      if (!shareId || shareId.trim() !== shareId) conflict();
      return open().route(kind, shareId) ? true : null;
    },
    source: (shareId: string) => providerShareSource(open().route(kind, shareId), sources.network.realm),
    nextSource: () => providerShareSource(open().selected(), sources.network.realm),
    lists: (endpoint: string) => ownedShareLists(open(), endpoint, sources.network.realm),
  });
}

export function createVaultRoutes(
  session: ShareVaultSession, profile: string, paths: readonly [string, string], sources: VaultRouteSources,
  captureProfile: () => VaultCheck,
) {
  type Locked = ReturnType<typeof openRoutes>;
  async function locked<T>(check: VaultCheck, use: (locked: Locked) => Promise<T>, view?: ShareWriteView) {
    return session.transact(paths[0], check, outer =>
      session.transact(paths[1], outer.check, async inner => {
        const profileCurrent = captureProfile();
        const grant = session.capture(profileCurrent, view);
        let active = true;
        const settlement = () => {
          if (!active) conflict();
          session.identity();
          profileCurrent();
          grant.receipt();
        };
        const lock = openRoutes(session, profile, paths, sources, () => {
          if (!active) conflict();
          profileCurrent();
          inner.check();
        }, settlement);
        try { return await use(lock); } finally { active = false; }
      }, view), view);
  }
  function withRoutes<T>(check: VaultCheck, use: (ports: ShareVaultRoutes) => Promise<T>, view?: ShareWriteView) {
    return locked(check, lock => use(lock.ports), view);
  }
  const access = Object.freeze({
    open: (check: VaultCheck) => reader(session, profile, paths, sources, captureProfile, check),
    commit<T>(check: VaultCheck, change: (writes: RouteChanges) => T) {
      return locked(check, async lock => lock.change(change));
    },
    withRoutes<T>(check: VaultCheck, use: (guest: ReturnType<ShareVaultRoutes['guest']['routes']>) => Promise<T>) {
      return withRoutes(check, ports => use(ports.guest.routes(check)));
    },
  });
  return Object.assign(withRoutes, { access });
}
