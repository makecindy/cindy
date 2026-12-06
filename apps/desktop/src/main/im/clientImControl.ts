import { HOOK_CONTROL_INVOKE } from '../../shared/hookControlIpc.js';
import { createIpcError } from '../../shared/ipc-errors.js';
import type { HostClient } from '../host-delegation.js';
import { isHostClientMode } from '../host-client-mode.js';
import { HOST_IM_LIST_BINDINGS, type ImBindingSnapshotRow } from '../../shared/imClientControl.js';

type Provider = 'telegram' | 'feishu' | 'discord';
type Owner = { dataOwnerId: string | null; ownerGeneration: number };
type Status = { kind: string; appId?: string; reason?: string };

const actions: Readonly<Partial<Record<string, string>>> = {
  'telegramBot:get-status': 'list',
  'telegramBot:set-config': 'connect',
  'telegramBot:set-online': 'online',
  'telegramBot:disconnect': 'remove',
  'feishuBot:get-state': 'list',
  'feishuBot:save': 'connect',
  'feishuBot:clear': 'remove',
  'feishuBot:reconnect': 'reconnect',
  'discordBot:get-status': 'list',
  'discordBot:set-config': 'connect',
  'discordBot:reconnect': 'reconnect',
  'discordBot:disconnect': 'remove',
  'discordBot:list-channels': 'channels',
  'discordBot:get-channel-access': 'channel-access',
  'discordBot:set-channel-access': 'set-channel-access',
};

export function isHostImProvider(provider: unknown): provider is Provider {
  return provider === 'telegram' || provider === 'feishu' || provider === 'discord';
}

export function rejectDesktopImChange(): never {
  throw createIpcError('UNSUPPORTED_CAPABILITY', 'IM transport settings are managed by the Host in client mode');
}

type HookControlChannel = (typeof HOOK_CONTROL_INVOKE)[keyof typeof HOOK_CONTROL_INVOKE];

export function registerUnsupportedClientHookControl(
  register: (channel: HookControlChannel, handler: () => never) => void,
): void {
  for (const channel of Object.values(HOOK_CONTROL_INVOKE)) register(channel, rejectDesktopImChange);
}

export function assertDesktopImWritable(provider: unknown): void {
  if (isHostClientMode() && isHostImProvider(provider)) rejectDesktopImChange();
}

export function createClientImControl(client: HostClient, readOwner: () => Owner | null) {
  return async (provider: Provider, channel: string, payload: unknown) => {
    const action = Object.hasOwn(actions, channel) && actions[channel];
    if (!action) return rejectDesktopImChange();
    const owner = readOwner();
    if (!owner?.dataOwnerId) throw createIpcError('PRECONDITION_FAILED', 'The Host account is not ready');
    const input = payload as Record<string, unknown> | null;
    let operation: Record<string, unknown> = { action };
    if (action === 'connect') {
      operation = provider === 'feishu'
        ? { action, appId: input?.appId, appSecret: input?.appSecret, service: input?.service }
        : { action, token: input?.token, ownerUserId: input?.ownerUserId };
    }
    if (channel === 'telegramBot:set-online') {
      if (typeof input?.online !== 'boolean') throw createIpcError('INVALID_PARAMS', 'online must be boolean');
      operation = { action: input.online ? 'online' : 'offline' };
    }
    if (action === 'set-channel-access') operation = { action, access: payload };
    const state = await client.request(
      `/control/im-client/${provider}`, { ...operation, owner }, AbortSignal.timeout(60_000),
    ) as {
      status: Status; appId?: string | null; botUsername?: string | null; service?: string; ownerUserId?: string | null;
      ownerOpenId?: string | null;
      saveTimedOut?: boolean; saveErrorStatus?: Status; guilds?: unknown[];
      verdict?: 'connected' | 'conflict' | 'error' | 'pending';
    };
    const current = readOwner();
    if (current?.dataOwnerId !== owner.dataOwnerId || current.ownerGeneration !== owner.ownerGeneration) {
      throw createIpcError('OWNER_CHANGED', 'The active account changed; try again');
    }
    if (action === 'channel-access' || action === 'set-channel-access') return state;
    const status = provider === 'discord' && state.appId ? { ...state.status, appId: state.appId } : state.status;
    if (action === 'channels') return { status, guilds: state.guilds };
    if (provider === 'feishu') {
      if (action === 'remove') return { ok: true };
      if (action !== 'list') return { verdict: state.verdict ?? 'error' };
      return {
        status: state.status.kind === 'connecting' ? 'testing' : state.status.kind,
        appId: state.appId ?? null, appSecret: null, hasSecret: Boolean(state.appId),
        ownerOpenId: state.ownerOpenId ?? null, lifecycleAnnouncement: false, service: state.service,
      };
    }
    return {
      status,
      ownerUserId: state.ownerUserId ?? null,
      ...(provider === 'telegram' ? { botUsername: state.botUsername ?? null } : { lifecycleAnnouncement: false }),
      ...(state.saveErrorStatus && { saveErrorStatus: state.saveErrorStatus }),
      ...(state.saveTimedOut && { saveTimedOut: true }),
    };
  };
}

export function createClientImBindingReader(client: HostClient, readOwner: () => Owner | null) {
  return async (): Promise<ImBindingSnapshotRow[]> => {
    const owner = readOwner();
    if (!owner?.dataOwnerId) throw createIpcError('PRECONDITION_FAILED', 'The Host account is not ready');
    const ownerIsCurrent = () => {
      const current = readOwner();
      return current?.dataOwnerId === owner.dataOwnerId && current.ownerGeneration === owner.ownerGeneration;
    };
    const request = () => client.request('/control/im-client/telegram', { action: HOST_IM_LIST_BINDINGS, owner }, AbortSignal.timeout(10_000));
    const rows = await request().catch(error => {
      if (ownerIsCurrent() && isTransientImReadError(error)) return request();
      throw error;
    });
    if (!ownerIsCurrent()) {
      throw createIpcError('OWNER_CHANGED', 'The active account changed; try again');
    }
    if (!Array.isArray(rows) || rows.some(row => !row || typeof row.channel !== 'string' ||
      typeof row.botContextId !== 'string' || typeof row.userId !== 'string' || typeof row.scopeKey !== 'string' ||
      typeof row.targetSessionId !== 'string' || !Number.isSafeInteger(row.attachedAt) ||
      (row.attachedViaCardMessageId !== null && typeof row.attachedViaCardMessageId !== 'string'))) {
      throw createIpcError('PRECONDITION_FAILED', 'The Host did not supply an IM binding snapshot');
    }
    return rows;
  };
}

function isTransientImReadError(error: unknown): boolean {
  const failure = error as { code?: unknown; name?: unknown } | null;
  return error instanceof TypeError || failure?.name === 'TimeoutError' ||
    failure?.code === 'CONNECTION_FAILED' || failure?.code === 'PRECONDITION_FAILED';
}

const stateChannels = {
  telegram: 'telegramBot:get-status',
  discord: 'discordBot:get-status',
  feishu: 'feishuBot:get-state',
} satisfies Record<Provider, string>;

/** Coalesce the provider's invalidations while a single authoritative read is in flight. */
export function createClientImStatusRelay(
  read: ReturnType<typeof createClientImControl>,
  readOwner: () => Owner | null,
  send: (channel: string, state: unknown) => void,
) {
  const flights = new Map<Provider, { owner: Owner; changed: boolean }>();
  const matches = (a: Partial<Owner> | undefined, b: Owner | null) =>
    Boolean(b?.dataOwnerId && a?.dataOwnerId === b.dataOwnerId && a.ownerGeneration === b.ownerGeneration);

  return (payload: unknown, stamp: unknown) => {
    const owner = readOwner();
    const provider = (payload as { provider?: unknown } | null)?.provider;
    if (!owner || !matches(stamp as Partial<Owner> | undefined, owner) || !isHostImProvider(provider)) return;
    const active = flights.get(provider);
    if (active && matches(active.owner, owner)) {
      active.changed = true;
      return;
    }
    const flight = { owner, changed: false };
    flights.set(provider, flight);
    const isCurrent = () => flights.get(provider) === flight && matches(owner, readOwner());
    const readState = () => read(provider, stateChannels[provider], undefined);
    const refresh = async () => {
      do {
        flight.changed = false;
        const state = await readState().catch(error => {
          if (isCurrent() && !flight.changed && isTransientImReadError(error)) {
            return readState().catch(() => undefined);
          }
        });
        if (!isCurrent()) return;
        if (!flight.changed && state) {
          const update = provider === 'feishu' && 'ownerOpenId' in state
            ? { status: state.status, error: null, ownerOpenId: state.ownerOpenId }
            : provider === 'telegram' && 'botUsername' in state
              ? { status: state.status, botUsername: state.botUsername }
              : { status: state.status };
          send(`${provider}Bot:status-change`, update);
        }
      } while (flight.changed);
    };
    void refresh().finally(() => {
      if (flights.get(provider) === flight) flights.delete(provider);
    }).catch(() => undefined);
  };
}

let control: ReturnType<typeof createClientImControl> | undefined;
let readBindings: ReturnType<typeof createClientImBindingReader> | undefined;
export function configureClientImBindingReader(next: typeof readBindings): void {
  readBindings = next;
}

export async function readClientImBindings(): Promise<ImBindingSnapshotRow[]> {
  if (!readBindings) return rejectDesktopImChange();
  return readBindings();
}
export function configureClientImControl(next: typeof control): void {
  control = next;
}

/** Keep both native and remote settings registrations on the same authority. */
export function routePersonalImCall<T>(channel: string, local: (payload: unknown) => T) {
  const prefix = channel.split(':', 1)[0];
  const provider = prefix?.endsWith('Bot') ? prefix.slice(0, -3) : null;
  return (payload: unknown) => {
    if (!isHostClientMode() || !isHostImProvider(provider)) return local(payload);
    if (!control) return rejectDesktopImChange();
    return control(provider, channel, payload);
  };
}
