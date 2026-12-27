import type { ProviderShareApi } from '@cindy/device-link';
import type { AgentNetSharingRoute } from '../../../../desktop/src/main/device-link/agentNetSharing.js';
import { sharingVaultFiles } from '../../../../desktop/src/main/device-link/agentNetSharingVaultCore.js';
import type { ProviderShareAliasCategory, ProviderShareAliasPorts } from '../../../../desktop/src/main/device-link/providerShareAliasApiCore.js';
import {
  createHostAgentNetShareRoutes, sameAgentNetShareOrigin,
  type HostAgentNetShareRoutesInput, type HostProviderShareAliasExtras,
} from './agentNetShareRoutesCore.js';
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
    aliasPorts(check: VaultCheck): ProviderShareAliasPorts;
    linkFor(route: AgentNetSharingRoute, invitation: string): string;
  };
}

export interface VaultRouteSources {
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

function openRoutes(session: ShareVaultSession, profile: string, files: readonly string[], sources: VaultRouteSources, check: VaultCheck) {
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
      aliasPorts: extra => aliases(sources.legacy(() => {
        extra();
        guarded();
        if (!network.allowLegacy()) conflict();
      }), sources.extras, extra),
      linkFor: (target, invitation) => open().linkFor(target, invitation),
    },
  };
  open();
  return ports;
}

export function createVaultRoutes(
  session: ShareVaultSession, profile: string, paths: readonly [string, string], sources: VaultRouteSources,
) {
  return async function withRoutes<T>(check: VaultCheck, use: (ports: ShareVaultRoutes) => Promise<T>, view?: ShareWriteView) {
    return session.transact(paths[0], check, outer =>
      session.transact(paths[1], outer.check, async inner => {
        const ports = openRoutes(session, profile, paths, sources, inner.check);
        return use(ports);
      }, view), view);
  };
}
