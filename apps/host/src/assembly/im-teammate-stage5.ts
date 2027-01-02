import { getDataOwnerLifetime } from '../../../desktop/src/main/appSessionState.js';
import {
  createOfficialBindingControl,
  type OfficialBindingPorts,
} from '../../../desktop/src/main/hook-control/officialBindingControlCore.js';
import { checkImSessionAuth, type ImSessionAuthPorts } from '../../../desktop/src/main/im/imSessionAuthCore.js';
import type { ImOrchestratorConfig } from '../../../desktop/src/main/im/shared/types.js';
import {
  createBotImConnectionAdd,
  parseBotImConnectionAddInput,
  type BotImConnectionAddPorts,
} from '../../../desktop/src/main/im/shared/botImConnectionAddCore.js';
import { isBotImConnectionId } from '../../../desktop/src/main/im/shared/botImConnectionStore.js';
import {
  createWecomRegistration,
  type WecomRegistrationPorts,
} from '../../../desktop/src/main/im/shared/botImWecomRegistrationCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { BotImConnectionGroupsPayload } from '../../../desktop/src/shared/botImConnection.js';
import type { NeutralHookProvider } from '../../../desktop/src/shared/hookControlIpc.js';
import { readGroupActivationInput, type GroupActivationInput } from '../agent/im-teammate-sources.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import { assertImDeliveryCurrent } from './im-personal.js';
import type { ImWriterAdmission } from '../official-settings-file.js';

export const IM_TEAMMATE_STAGE5_CHANNELS = [
  'botImConnection:add',
  'botImConnection:get-imessage-config',
  'botImConnection:update-imessage-config',
  'botImConnection:list-groups',
  'botImConnection:set-group-activation',
  'botImConnection:list-discord-channels',
  'botImConnection:list-adoptable',
  'botImConnection:adopt',
  'botImConnection:wecom-registration-begin',
  'botImConnection:wecom-registration-cancel',
  'discordBot:check-session-auth',
  'telegramBot:check-session-auth',
  'telegramBot:list-groups',
  'feishuBot:registration-begin',
  'feishuBot:registration-cancel',
  'maker:hook-control:provider-bind-start',
  'maker:hook-control:provider-bind-cancel',
  'maker:hook-control:provider-bind-confirm',
  'maker:hook-control:provider-bind-select',
  'maker:hook-control:provider-open-action',
  'maker:hook-control:cancel-pending-bind',
  'maker:hook-control:telegram-groups-list',
] as const;

export type ImTeammateStage5Channel = (typeof IM_TEAMMATE_STAGE5_CHANNELS)[number];

export interface ImTeammateHolder {
  readonly ownerId: string;
  readonly holdGeneration: number;
}

export interface ImTeammateAdoption {
  listAdoptable(): Promise<unknown>;
  adopt(payload: unknown, assertCurrent: () => void, assertCommittedOwner: () => void): Promise<unknown>;
}

export interface ImTeammateStage5Ports {
  admission(): ImWriterAdmission | null;
  holder(): ImTeammateHolder | null;
  connections(): BotImConnectionAddPorts | null;
  groupActivation(): ((input: GroupActivationInput, guard: () => void) => Promise<BotImConnectionGroupsPayload>) | null;
  adoption(): ImTeammateAdoption | null;
  wecom(): WecomRegistrationPorts | null;
  sessionAuth(): (Omit<ImSessionAuthPorts, 'assertCurrent'> & { config(channel: 'telegram' | 'discord'): ImOrchestratorConfig }) | null;
  telegramGroups(): (() => Promise<unknown>) | null;
  feishuRegistration(): ((channel: 'feishuBot:registration-begin' | 'feishuBot:registration-cancel', payload: unknown) => Promise<unknown>) | null;
  official(): Omit<OfficialBindingPorts, 'captureAccount'> | null;
}

const CLOSED = 'Teammate IM runtime is not held by this Host';

function requireConnectionId(payload: unknown): string {
  const id = (payload as { id?: unknown } | null)?.id;
  if (!isBotImConnectionId(id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
  return id;
}

function available<T>(port: T | null): T {
  if (port === null) throwIpcError('UNSUPPORTED_CAPABILITY', CLOSED);
  return port;
}

function current<P extends object, O extends object = Record<never, never>>(get: () => P | null, overrides = {} as O): P & O {
  return new Proxy(overrides, {
    get(target, key) {
      if (key in target) return (target as Record<PropertyKey, unknown>)[key];
      const port = available(get()) as Record<PropertyKey, unknown>;
      const value = port[key];
      return typeof value === 'function' ? value.bind(port) : value;
    },
  }) as P & O;
}

export function createImTeammateStage5(ports: ImTeammateStage5Ports) {
  const enter = () => {
    const admission = ports.admission();
    const holder = ports.holder();
    if (!admission || !holder) throwIpcError('UNSUPPORTED_CAPABILITY', CLOSED);
    admission.assertCurrent();
    const { ownerId, holdGeneration } = holder;
    const sameOwner = () => {
      if (ports.admission() !== admission || ports.holder()?.ownerId !== ownerId) throwIpcError('PRECONDITION_FAILED', 'IM writer changed');
      assertImDeliveryCurrent(admission);
    };
    const guard = () => {
      sameOwner();
      admission.assertCurrent();
      if (ports.holder()?.holdGeneration !== holdGeneration) throwIpcError('PRECONDITION_FAILED', 'IM writer changed');
    };
    return Object.assign(guard, {
      sameLease: () => { try { sameOwner(); admission.assertCurrent(); return true; } catch { return false; } },
      sameOwner,
    });
  };
  const settle = async <T>(guard: () => void, run: () => Promise<T> | T): Promise<T> => {
    guard();
    const value = await run();
    guard();
    return value;
  };
  const leases = new WeakMap<ImWriterAdmission, number>();
  let leaseCount = 0;
  const leaseId = (admission: ImWriterAdmission) => {
    if (!leases.has(admission)) leases.set(admission, ++leaseCount);
    return leases.get(admission);
  };
  const pinned = () => {
    const port = available(ports.connections());
    return createBotImConnectionAdd(current(() => port, { instantiateMissing: false }));
  };
  let connectionQueue: Promise<unknown> = Promise.resolve();
  const serialConnections = <T>(run: (core: ReturnType<typeof pinned>) => Promise<T>): Promise<T> => {
    const core = pinned();
    const next = connectionQueue.then(() => run(core));
    connectionQueue = next.catch(() => undefined);
    return next;
  };
  const wecomCore = createWecomRegistration(current(ports.wecom, {
    isOwnerBoundaryPending: () => ports.wecom()?.isOwnerBoundaryPending() ?? true,
    ownerKey: () => {
      const owner = ports.wecom()?.ownerKey() ?? null;
      const holder = ports.holder();
      const admission = ports.admission();
      return owner && holder && admission ? [owner, holder.ownerId, holder.holdGeneration, leaseId(admission)].join('\u0000') : null;
    },
    assertWritable: () => {
      const admission = ports.admission();
      if (!admission) throwIpcError('UNSUPPORTED_CAPABILITY', CLOSED);
      admission.assertCurrent();
      available(ports.wecom()).assertWritable();
    },
    onStatus: (...args: Parameters<WecomRegistrationPorts['onStatus']>) => {
      ports.wecom()?.onStatus(...args);
    },
  }));
  const officialCore = createOfficialBindingControl(current(ports.official, {
    captureAccount: enter,
    captureSelectionOwner: () => {
      const { sameOwner } = enter();
      const lifetime = getDataOwnerLifetime();
      return () => {
        sameOwner();
        if (getDataOwnerLifetime() !== lifetime) throwIpcError('PRECONDITION_FAILED', 'IM writer changed');
      };
    },
  }));
  const wecom = () => { available(ports.wecom()); return wecomCore; };
  const binding = () => { available(ports.official()); return officialCore; };
  const sessionAuth = (channel: 'telegram' | 'discord'): HostIpcBinding => () => {
    const guard = enter();
    const port = available(ports.sessionAuth());
    return checkImSessionAuth(channel, port.config(channel), { ...port, assertCurrent: guard });
  };
  const feishu = (channel: 'feishuBot:registration-begin' | 'feishuBot:registration-cancel'): HostIpcBinding => ([payload]) => {
    const guard = enter();
    const run = available(ports.feishuRegistration());
    return settle(guard, () => run(channel, { ...(payload as object | null), assertWritable: guard }));
  };

  const bindings: Record<ImTeammateStage5Channel, HostIpcBinding> = {
    'botImConnection:add': ([payload]) => {
      const guard = enter();
      const input = parseBotImConnectionAddInput(payload);
      return serialConnections(core => core.add(input, { assertCurrent: guard, canRollback: guard.sameLease, assertCommittedOwner: guard.sameOwner }));
    },
    'botImConnection:get-imessage-config': ([payload]) => {
      const guard = enter();
      const config = pinned().getIMessageConfig(requireConnectionId(payload));
      guard();
      return config;
    },
    'botImConnection:update-imessage-config': ([payload]) => {
      const guard = enter();
      const id = requireConnectionId(payload);
      return serialConnections(core => core.updateIMessageConfig(id, (payload as { config?: unknown }).config, guard, guard.sameOwner));
    },
    'botImConnection:list-groups': ([payload]) => {
      const guard = enter();
      return pinned().listGroups(requireConnectionId(payload), guard);
    },
    'botImConnection:set-group-activation': ([payload]) => {
      const guard = enter();
      const input = readGroupActivationInput(payload);
      const commit = available(ports.groupActivation());
      return serialConnections(() => commit(input, guard));
    },
    'botImConnection:list-discord-channels': ([payload]) => {
      const guard = enter();
      const view = pinned().listDiscordChannels(requireConnectionId(payload));
      guard();
      return view;
    },
    'botImConnection:list-adoptable': () => {
      const guard = enter();
      const adoption = available(ports.adoption());
      return settle(guard, () => adoption.listAdoptable());
    },
    'botImConnection:adopt': async ([payload]) => {
      const guard = enter();
      const adopted = await available(ports.adoption()).adopt(payload, guard, guard.sameOwner);
      guard.sameOwner();
      return adopted;
    },
    'botImConnection:wecom-registration-begin': ([payload]) => {
      const guard = enter();
      return settle(guard, () => wecom().begin(payload));
    },
    'botImConnection:wecom-registration-cancel': ([payload]) => {
      enter();
      return wecom().cancel(payload);
    },
    'discordBot:check-session-auth': sessionAuth('discord'),
    'telegramBot:check-session-auth': sessionAuth('telegram'),
    'telegramBot:list-groups': () => {
      const guard = enter();
      const list = available(ports.telegramGroups());
      return settle(guard, list);
    },
    'feishuBot:registration-begin': feishu('feishuBot:registration-begin'),
    'feishuBot:registration-cancel': feishu('feishuBot:registration-cancel'),
    'maker:hook-control:provider-bind-start': ([payload]) => binding().bindStart(payload),
    'maker:hook-control:provider-bind-cancel': ([payload]) => binding().bindCancel(payload),
    'maker:hook-control:provider-bind-confirm': ([payload]) => binding().bindConfirm(payload),
    'maker:hook-control:provider-bind-select': ([payload]) => binding().bindSelect(payload),
    'maker:hook-control:provider-open-action': ([payload]) => binding().openAction(payload),
    'maker:hook-control:cancel-pending-bind': () => binding().cancelPendingBind(),
    'maker:hook-control:telegram-groups-list': ([payload]) => binding().telegramGroupsList(payload),
  };

  return {
    bindings,
    deliverOfficialUrl<T>(provider: NeutralHookProvider, url: string, open: (url: string) => T): T | undefined {
      return ports.official() ? officialCore.deliverUrl(provider, url, open) : undefined;
    },
  };
}
