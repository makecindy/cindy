import { listTelegramKnownGroupsForStableBinding } from '../../../desktop/src/main/hook-control/groupWindow.js';
import type { OfficialBindingManager } from '../../../desktop/src/main/hook-control/officialBindingControlCore.js';
import { resolveImSessionDefaults } from '../../../desktop/src/main/im/defaultSessionSettings.js';
import { DISCORD_ORCHESTRATOR_CONFIG } from '../../../desktop/src/main/im/discord/index.js';
import { TELEGRAM_ORCHESTRATOR_CONFIG } from '../../../desktop/src/main/im/telegram/index.js';
import { readTelegramBehavior } from '../../../desktop/src/main/im/telegram/behaviorStore.js';
import { listTelegramKnownGroups } from '../../../desktop/src/main/im/telegram/groupWindow.js';
import { checkImRouteAuth } from '../../../desktop/src/main/im/shared/authCheck.js';
import type { ImSessionAuthPorts } from '../../../desktop/src/main/im/imSessionAuthCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { assertImDeliveryCurrent, createImPersonalBindings, IM_PERSONAL_RUNTIME_CHANNELS, type ImPersonalPorts } from '../assembly/im-personal.js';
import { createImTeammateStage5, type ImTeammateStage5Ports } from '../assembly/im-teammate-stage5.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import { captureImOwnerDatabase, createHostPersonalChannelSource } from './im-personal-sources.js';
import { createTeammateSources, serializeTeammateChange, withConnectionBotLock, type TeammateRuntime } from './im-teammate-sources.js';

interface HostImRuntime extends TeammateRuntime, Pick<ImSessionAuthPorts, 'authDeps' | 'pluginEngineName'> {
  channel: Parameters<typeof createHostPersonalChannelSource>[2];
  personal: ImPersonalPorts['personal'];
  telegramContextId(): string;
  listAdoptable(): Promise<unknown>;
  feishuRegistration: ImTeammateStage5Ports['feishuRegistration'];
  manager(): OfficialBindingManager;
  assertCurrent(): void;
  assertDeliveryCurrent?(): void;
}

export function createHostImSources(ports: Pick<ImTeammateStage5Ports, 'admission' | 'holder'>, runtime: HostImRuntime) {
  const account = captureImOwnerDatabase();
  const lease = ports.admission();
  const owner = ports.holder()?.ownerId;
  const assertDelivery = () => {
    if (!lease || !owner || ports.admission() !== lease || ports.holder()?.ownerId !== owner)
      throwIpcError('PRECONDITION_FAILED', 'IM writer changed');
    assertImDeliveryCurrent(lease);
    account.assertOwner();
    if (runtime.assertDeliveryCurrent) runtime.assertDeliveryCurrent();
    else runtime.assertCurrent();
  };
  const assertWriter = () => {
    assertDelivery();
    lease!.assertCurrent();
    runtime.assertCurrent();
  };
  assertWriter();
  const captureWrite = (enter = assertWriter) => {
    enter();
    const generation = ports.holder()?.holdGeneration;
    return () => {
      assertWriter();
      if (ports.holder()?.holdGeneration !== generation) throwIpcError('PRECONDITION_FAILED', 'IM writer changed');
    };
  };
  const sources = (enter = assertWriter) => createTeammateSources(runtime, captureWrite(enter), assertWriter, assertDelivery);
  const admission = () => {
    try { assertDelivery(); return lease; } catch { return null; }
  };
  const personal = createImPersonalBindings({
    admission, personal: runtime.personal,
    connections: () => sources().personal,
    personalChannel: () => createHostPersonalChannelSource(captureWrite(), assertDelivery, runtime.channel),
  });
  const teammate = createImTeammateStage5({
    admission, holder: ports.holder,
    connections: () => sources().connections,
    groupActivation: () => sources().groupActivation,
    adoption: () => null,
    wecom: () => admission() ? sources(assertDelivery).wecom : null,
    sessionAuth: () => ({
      config: channel => channel === 'telegram' ? TELEGRAM_ORCHESTRATOR_CONFIG : DISCORD_ORCHESTRATOR_CONFIG,
      resolveDefaults: resolveImSessionDefaults, checkAuth: checkImRouteAuth,
      authDeps: runtime.authDeps, pluginEngineName: id => runtime.pluginEngineName(id),
    }),
    telegramGroups: () => async () => {
      const current = captureWrite();
      const groups = await listTelegramKnownGroups(runtime.telegramContextId());
      current();
      const activation = readTelegramBehavior().groupActivation;
      return { groups: groups.map(group => ({ ...group, activation: activation?.[group.chatId] ?? 'mention' })) };
    },
    feishuRegistration: () => runtime.feishuRegistration(),
    official: () => ({ manager: () => runtime.manager(), listKnownGroups: listTelegramKnownGroupsForStableBinding, userScreenOpener: false }),
  });
  const bindings: Record<string, HostIpcBinding> = { ...personal, ...teammate.bindings };
  for (const name of IM_PERSONAL_RUNTIME_CHANNELS) delete bindings[name];
  delete bindings['botImConnection:adopt'];
  bindings['botImConnection:list-adoptable'] = async () => {
    const current = captureWrite();
    const result = await runtime.listAdoptable();
    current();
    return result;
  };
  for (const key of ['botImConnection:add', 'botImConnection:remove', 'botImConnection:set-discord-channel-access',
    'botImConnection:set-group-activation', 'botImConnection:update-imessage-config']) {
    const binding = bindings[key];
    bindings[key] = (args, context) => {
      const current = captureWrite();
      const change = () => serializeTeammateChange(async () => {
        current();
        const result = await binding(args, context);
        assertDelivery();
        return result;
      });
      return key === 'botImConnection:update-imessage-config'
        ? withConnectionBotLock((args[0] as { id?: unknown } | undefined)?.id, change) : change();
    };
  }
  return { bindings, deliverOfficialUrl: teammate.deliverOfficialUrl };
}
