import { removeConnection, type ConnectionRemovalDeps } from '../../../desktop/src/main/im/shared/botImConnectionCore.js';
import { isBotImConnectionId } from '../../../desktop/src/main/im/shared/botImConnectionStore.js';
import {
  beginFeishuRegistration,
  cancelFeishuRegistration,
  type FeishuRegistrationDeps,
} from '../../../desktop/src/main/im/shared/botImFeishuRegistrationCore.js';
import { createPersonalChannelCore, type PersonalChannelCoreDeps } from '../../../desktop/src/main/im/shared/personalChannelCore.js';
import { isPersonalChannel, type PersonalChannel } from '../../../desktop/src/main/im/shared/personalChannelStore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { BotImConnectionListPayload, BotImDiscordChannelsPayload } from '../../../desktop/src/shared/botImConnection.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import type { ImWriterAdmission } from '../official-settings-file.js';

export const IM_PERSONAL_RUNTIME_CHANNELS = [
  'discordBot:disconnect',
  'discordBot:reconnect',
  'discordBot:set-config',
  'discordBot:get-channel-access',
  'discordBot:list-channels',
  'discordBot:set-channel-access',
  'feishuBot:save',
  'feishuBot:clear',
  'feishuBot:reconnect',
  'telegramBot:disconnect',
  'telegramBot:set-config',
  'telegramBot:set-online',
] as const;

export const IM_PERSONAL_CHANNELS = [
  ...IM_PERSONAL_RUNTIME_CHANNELS,
  'botImConnection:feishu-registration-begin',
  'botImConnection:feishu-registration-cancel',
  'botImConnection:list',
  'botImConnection:remove',
  'botImConnection:set-discord-channel-access',
  'imPersonalChannel:get',
  'imPersonalChannel:set-companion',
  'imPersonalChannel:set-project',
] as const;

export type ImPersonalRuntimeProvider = 'telegram' | 'feishu' | 'discord';

export interface HostTeammateConnections {
  listPayload(): BotImConnectionListPayload;
  removal: ConnectionRemovalDeps;
  setDiscordAccess(id: string, access: unknown): Promise<BotImDiscordChannelsPayload>;
  feishuRegistration: FeishuRegistrationDeps;
}

export interface ImPersonalPorts {
  admission(): ImWriterAdmission | null;
  personal(provider: ImPersonalRuntimeProvider, channel: string, payload: unknown): Promise<unknown>;
  connections(): HostTeammateConnections | null;
  personalChannel(): PersonalChannelCoreDeps | null;
}

export function assertImDeliveryCurrent(lease: ImWriterAdmission & { assertDeliveryCurrent?(): void }): void {
  if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
  else lease.assertCurrent();
}

function providerOf(channel: string): ImPersonalRuntimeProvider {
  const prefix = channel.slice(0, channel.indexOf('Bot:'));
  if (prefix === 'telegram' || prefix === 'feishu' || prefix === 'discord') return prefix;
  throw new Error(`not a personal IM runtime channel: ${channel}`);
}

function requireConnectionId(payload: unknown): string {
  const id = (payload as { id?: unknown } | null)?.id;
  if (!isBotImConnectionId(id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
  return id;
}

function requireChannel(payload: unknown): PersonalChannel {
  const channel = (payload as { channel?: unknown } | null)?.channel;
  if (!isPersonalChannel(channel)) throwIpcError('INVALID_PARAMS', 'channel is invalid');
  return channel;
}

export function createImPersonalBindings(ports: ImPersonalPorts): Record<(typeof IM_PERSONAL_CHANNELS)[number], HostIpcBinding> {
  const admitted = (): ImWriterAdmission => {
    const admission = ports.admission();
    if (!admission) throwIpcError('UNSUPPORTED_CAPABILITY', 'Personal IM settings are still managed by Desktop');
    admission.assertCurrent();
    return admission;
  };
  const settle = async <T>(admission: ImWriterAdmission, run: () => Promise<T> | T): Promise<T> => {
    const value = await run();
    if (ports.admission() !== admission) throwIpcError('PRECONDITION_FAILED', 'IM writer changed');
    assertImDeliveryCurrent(admission);
    return value;
  };
  const connections = (): HostTeammateConnections => {
    const current = ports.connections();
    if (!current) throwIpcError('UNSUPPORTED_CAPABILITY', 'Teammate IM connections are not available on this Host');
    return current;
  };
  const guardedRemoval = (admission: ImWriterAdmission, deps: ConnectionRemovalDeps): ConnectionRemovalDeps => ({
    ...deps,
    assertCurrent: () => { admission.assertCurrent(); deps.assertCurrent?.(); },
    assertWritable: channel => { admission.assertCurrent(); deps.assertWritable(channel); },
  });
  const guardedRegistration = (admission: ImWriterAdmission, deps: FeishuRegistrationDeps): FeishuRegistrationDeps => ({
    ...deps,
    isOwnerBoundaryPending: () => {
      try { admission.assertCurrent(); } catch { return true; }
      return deps.isOwnerBoundaryPending();
    },
    addConnection: (input, options) => {
      admission.assertCurrent();
      return deps.addConnection(input, options);
    },
  });
  const personalChannel = (admission: ImWriterAdmission) => {
    const deps = ports.personalChannel();
    if (!deps) throwIpcError('UNSUPPORTED_CAPABILITY', 'Personal channel settings are not available on this Host');
    return createPersonalChannelCore({
      ...deps,
      assertOwnerSettled: ownerKey => { assertImDeliveryCurrent(admission); deps.assertOwnerSettled(ownerKey); },
    });
  };

  const runtimeBinding = (channel: (typeof IM_PERSONAL_RUNTIME_CHANNELS)[number]): HostIpcBinding => ([payload]) => {
    const admission = admitted();
    return settle(admission, () => ports.personal(providerOf(channel), channel, payload));
  };
  const runtime = {} as Record<(typeof IM_PERSONAL_RUNTIME_CHANNELS)[number], HostIpcBinding>;
  for (const channel of IM_PERSONAL_RUNTIME_CHANNELS) runtime[channel] = runtimeBinding(channel);

  return {
    ...runtime,
    'botImConnection:list': () => {
      admitted();
      return connections().listPayload();
    },
    'botImConnection:remove': ([payload]) => {
      const admission = admitted();
      const id = requireConnectionId(payload);
      return settle(admission, () => removeConnection(guardedRemoval(admission, connections().removal), id));
    },
    'botImConnection:set-discord-channel-access': ([payload]) => {
      const admission = admitted();
      const p = (payload ?? {}) as { id?: unknown; access?: unknown };
      const id = requireConnectionId(p);
      return settle(admission, () => connections().setDiscordAccess(id, p.access));
    },
    'botImConnection:feishu-registration-begin': ([payload]) => {
      const admission = admitted();
      return settle(admission, () => beginFeishuRegistration(guardedRegistration(admission, connections().feishuRegistration), payload, admission));
    },
    'botImConnection:feishu-registration-cancel': ([payload]) => {
      const lease = admitted();
      const deps = connections().feishuRegistration;
      if (deps.isOwnerBoundaryPending()) throwIpcError('PRECONDITION_FAILED', 'OWNER_SCOPE_CHANGED');
      return cancelFeishuRegistration(payload, { owner: deps.activeOwnerKey(), lease });
    },
    'imPersonalChannel:get': ([payload]) => {
      const admission = admitted();
      return settle(admission, () => personalChannel(admission).readState(requireChannel(payload)));
    },
    'imPersonalChannel:set-project': ([payload]) => {
      const admission = admitted();
      const projectDir = (payload as { projectDir?: unknown } | null)?.projectDir ?? null;
      return settle(admission, () => personalChannel(admission).setProject(requireChannel(payload), projectDir));
    },
    'imPersonalChannel:set-companion': ([payload]) => {
      const admission = admitted();
      const botId = (payload as { companionBotId?: unknown } | null)?.companionBotId ?? null;
      return settle(admission, () => personalChannel(admission).setCompanion(requireChannel(payload), botId));
    },
  };
}
