import { AsyncLocalStorage } from 'node:async_hooks';
import {
  createProviderGroupGuestRelay, type ProviderGroupGuestRelayDeps,
} from '../../../../desktop/src/main/provider-group/guestRelay.js';
import type {
  GroupRelayLoad, GroupRelayMember, GroupRelayPlan, RemoteAgentGroupRelayDeps,
} from '../../../../desktop/src/main/remote-agent/host/runHost.js';

type Scope = ReturnType<ProviderGroupGuestRelayDeps['scope']>;
type Config = NonNullable<ReturnType<ProviderGroupGuestRelayDeps['readGroup']>>;
type Member = Config['members'][number];
type Check = () => void;
type Relay = RemoteAgentGroupRelayDeps;
type Plan = Parameters<Relay['plan']>[0];

export interface ShareGroupRelayPorts extends Pick<ProviderGroupGuestRelayDeps, 'now' | 'readGroup' | 'readResetAt' | 'readLocalReservePercent'> {
  owner: Scope;
  capture(providerId: string): Check;
  admit(): void;
  reshareAllows(device: string, key: string): boolean;
  noteReshareDenied(device: string, key: string): void;
  reshareNeedsUpdate(device: string): boolean;
  connect(device: string, check: Check): ReturnType<Relay['connect']>;
  bindFastPolicy(input: Parameters<NonNullable<Relay['bindFastPolicy']>>[0], check: Check): Promise<void>;
  canSwitchMemberAccount(input: Parameters<NonNullable<Relay['canSwitchMemberAccount']>>[0], check: Check): Promise<boolean>;
}

function denied(): never {
  throw new Error('PROVIDER_SHARE_GROUP_RELAY_UNAVAILABLE');
}

function matches(row: Member, member: GroupRelayMember): boolean {
  return row.key === member.memberKey && row.providerId === member.providerId
    && (row.kind === 'local'
      ? !member.agentDeviceId && row.agentDeviceId === null && !member.sameAccount
      : !!row.agentDeviceId && row.agentDeviceId === member.agentDeviceId && member.sameAccount === (row.kind === 'device'));
}

function usable(config: Config | null, key: string): Member | undefined {
  const rows = config?.members.filter(row => row.key === key);
  if (!rows || rows.length !== 1 || rows[0].paused) return;
  const row = rows[0];
  if (row.kind === 'local' ? row.key !== 'local' || row.agentDeviceId !== null : !row.agentDeviceId || row.key === 'local') return;
  return row;
}

function lease(load: GroupRelayLoad, current: Check, check: NonNullable<GroupRelayLoad['assertOpen']>): GroupRelayLoad {
  let released = false;
  function release() {
    if (released) return;
    released = true;
    load.release();
  }
  return {
    release,
    assertOpen(id, member, key) {
      if (released) denied();
      check(id, member, key);
    },
    setRunning(running) {
      if (released) return;
      try {
        current();
        load.setRunning(running);
      } catch {
        release();
      }
    },
  };
}

export function createProviderShareGroupRelayCore(ports: ShareGroupRelayPorts) {
  const { owner } = ports;
  const planning = new AsyncLocalStorage<Scope>();
  function current() {
    if (!owner.isCurrent()) denied();
  }
  function admit() {
    current();
    ports.admit();
    current();
  }
  function permits(row: Member, key?: string) {
    return row.kind !== 'share' || !!key && !!row.agentDeviceId && ports.reshareAllows(row.agentDeviceId, key);
  }
  function readGroup(id: string) {
    current();
    const config = ports.readGroup(id);
    current();
    return config;
  }
  function allowed(id: string, member: GroupRelayMember, key?: string) {
    try {
      const row = usable(readGroup(id), member.memberKey);
      return !!row && matches(row, member) && permits(row, key) && owner.isCurrent();
    } catch { return false; }
  }
  function reserveLoad(id: string, key: string, verify: Check, guest?: string) {
    return lease(owner.externalLoad.trackRelay(id, key), current, (providerId, member, reshareKey) => {
      if (id !== providerId || key !== member.memberKey || (guest !== undefined && guest !== reshareKey)) denied();
      admit();
      if (!allowed(id, member, reshareKey)) denied();
      verify();
    });
  }
  function capture(id: string) {
    current();
    const check = ports.capture(id);
    const config = readGroup(id);
    const version = JSON.stringify(config);
    return {
      config,
      verify() {
        if (JSON.stringify(readGroup(id)) !== version) denied();
        check();
        current();
      },
    };
  }
  type Connection = ReturnType<Relay['connect']>;
  type Poller = Connection['poller'];
  const guardedPollers = new WeakMap<Poller, Poller>();
  function guardInvoke(invoke: Connection['invoke']): Connection['invoke'] {
    return async (args, options) => {
      admit();
      try {
        return await invoke(args, {
          ...options,
          preSend() { options?.preSend?.(); admit(); },
          beforeDispatch() { options?.beforeDispatch?.(); admit(); },
        });
      } finally {
        current();
      }
    };
  }
  function guardPoller(raw: Poller) {
    const existing = guardedPollers.get(raw);
    if (existing) return existing;
    const invoke = guardInvoke(raw.invoke);
    const register = (run: Parameters<Poller['register']>[0]) => {
      current();
      raw.register(run, { current, admit });
    };
    const view = new Proxy(raw, {
      get(target, key) {
        if (key === 'invoke') return invoke;
        if (key === 'register') return register;
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    guardedPollers.set(raw, view);
    return view;
  }
  const connect: Relay['connect'] = device => {
    if (!device) denied();
    admit();
    const connection = ports.connect(device, admit);
    current();
    return {
      poller: guardPoller(connection.poller),
      invoke: guardInvoke((args, options) => connection.invoke(args, options)),
    };
  };
  const relay = createProviderGroupGuestRelay({
    scope: () => planning.getStore() ?? owner,
    readGroup, connect, now: () => ports.now(),
    readResetAt: failure => ports.readResetAt?.(failure) ?? null,
    ...(ports.readLocalReservePercent ? { readLocalReservePercent: providerId => ports.readLocalReservePercent!(providerId) } : {}),
    reshareAllows: (device, key) => !!key && ports.reshareAllows(device, key),
    reshareNeedsUpdate: device => ports.reshareNeedsUpdate(device),
    log: { warn() {} },
  });

  async function plan(input: Plan): Promise<GroupRelayPlan | null> {
    let reserved: GroupRelayLoad | undefined;
    let transferred = false;
    let finished = false;
    try {
      const { providerId: id, reshareKey, onlyMember, reserve } = input;
      const exclude = new Set(input.exclude);
      const { config, verify } = capture(id);
      verify();
      if (!config) return null;
      let selected: Member | undefined;
      let held: string | undefined;
      const validate = (key: string) => {
        const row = usable(config, key);
        if (!row || exclude.has(key) || (onlyMember !== undefined && onlyMember !== key) || !permits(row, reshareKey)) denied();
        verify();
        return row;
      };
      const scope: Scope = {
        isCurrent: () => owner.isCurrent(),
        router: {
          ...owner.router,
          async pick(request) {
            admit();
            verify();
            const result = await owner.router.pick(request);
            if (result.kind === 'member') {
              const row = validate(result.member.key);
              if (request.exclude?.has(row.key) || row.kind !== result.member.kind
                || row.providerId !== result.member.providerId || row.agentDeviceId !== result.member.agentDeviceId) denied();
              selected = row;
            }
            return result;
          },
        },
        externalLoad: {
          ...owner.externalLoad,
          trackRelay(group, key) {
            if (finished || reserved || group !== id) denied();
            admit();
            validate(key);
            held = key;
            reserved = reserveLoad(group, key, verify, reshareKey);
            return reserved;
          },
        },
      };
      const result = await planning.run(scope, () => relay.plan({ ...input, exclude }));
      verify();
      if (!result) denied();
      if (result.kind === 'unavailable') return result;
      if (!selected || (reserve && (!reserved || result.load !== reserved || held !== selected.key))) denied();
      const row = validate(selected.key);
      if (result.kind === 'local' ? row.kind !== 'local' : !matches(row, result)) denied();
      transferred = true;
      return result;
    } catch {
      return { kind: 'unavailable' };
    } finally {
      finished = true;
      if (!transferred) reserved?.release();
    }
  }

  function failure(id: string, member: GroupRelayMember, apply: () => boolean) {
    try {
      const row = usable(readGroup(id), member.memberKey);
      if (!row || !matches(row, member)) return false;
      admit();
      return apply() && owner.isCurrent();
    } catch { return false; }
  }

  const groupRelay: Relay = {
    plan, connect,
    async bindFastPolicy(input) {
      admit();
      await ports.bindFastPolicy(input, admit);
      current();
    },
    async canSwitchMemberAccount(input) {
      if (!input.member.sameAccount || !input.member.agentDeviceId) return false;
      try {
        admit();
        const canSwitch = await ports.canSwitchMemberAccount(input, admit);
        return canSwitch && owner.isCurrent();
      } catch { return false; }
    },
    isMemberAllowed(id, key) {
      try {
        const config = readGroup(id);
        return config ? !!usable(config, key) : key === 'local';
      } catch { return false; }
    },
    isSwitchMemberCurrent(id, member, key) {
      try {
        return allowed(id, member, key) && readGroup(id)?.autoSwitch === true;
      } catch { return false; }
    },
    noteReshareDenied(device, key) {
      if (!device || !key) denied();
      admit();
      ports.noteReshareDenied(device, key);
    },
    noteStartFailure(id, member, error, model) {
      return failure(id, member, () => relay.noteStartFailure(id, member, error, model));
    },
    noteRunFailure(id, member, error, model) {
      return failure(id, member, () => relay.noteRunFailure(id, member, error, model));
    },
    trackRun(id, key) {
      const { config, verify } = capture(id);
      if (config ? !usable(config, key) : key !== 'local') denied();
      admit();
      verify();
      return reserveLoad(id, key, verify);
    },
    forget: (device, key) => relay.forget(device, key),
  };
  return {
    groupRelay,
    sharedImageMemberAllowed: allowed,
    decisionMemberAllowed: allowed,
    async sharedStatus(providerId: string, controller?: string) {
      try {
        const { verify } = capture(providerId);
        const result = await relay.sharedStatus(providerId, controller);
        verify();
        return result;
      } catch { return null; }
    },
  };
}
