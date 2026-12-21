import type { MessageSourcePlugin } from '@cindy/maker-shared/message-source';
import type { ModelRoute } from '@cindy/maker-shared/model-route';

import {
  AccountPreferenceError,
  createAccountPreferences,
  type AccountPreferenceRequest,
} from '../../../desktop/src/main/account-preferences/accountPreferencesCore.js';
import type { PeerInbox } from '../../../desktop/src/main/peer-inbox/peerInboxCore.js';
import {
  createPeerInboxHolder,
  type PeerInboxHolderPorts,
  type PeerInboxHost,
  type PeerInboxRoute,
} from '../../../desktop/src/main/peer-inbox/peerInboxHolderCore.js';

export interface HostPeerInboxHandoff {
  sourcePlugin: MessageSourcePlugin;
  peerInbox: { messageId: string; claimClientId?: string };
  firstInput: boolean;
}

export interface HostPeerInboxPorts {
  ready(): boolean;
  profileHoldGeneration(): number;
  request: AccountPreferenceRequest;
  subscribePreferenceChanges: PeerInboxHolderPorts['subscribePreferenceChanges'];
  bindTurnOutcome: PeerInboxHolderPorts['bindTurnOutcome'];
  ownerKey(): string;
  localStateFile(): string;
  deviceName(): string;
  defaultRoute(): PeerInboxRoute | undefined;
  taskTitle(name: string): string;
  createTask(input: Record<string, unknown>, assertCurrent: () => void): Promise<void>;
  discardTask(sessionId: string, assertCurrent: () => void): Promise<void>;
  enqueue(
    sessionId: string,
    item: { clientId: string; text: string },
    handoff: HostPeerInboxHandoff,
    assertCurrent: () => void,
  ): Promise<{ ok: true } | { ok: false; errorCode: string }>;
  isSessionUsable(sessionId: string): Promise<boolean>;
  hasPendingInput: PeerInboxHost['hasPendingInput'];
  publishChanged(): void;
  createId(): string;
  warn(message: string): void;
}

export function hostPeerInboxRoute(route: ModelRoute | undefined): PeerInboxRoute | undefined {
  if (!route || route.agentDeviceId) return undefined;
  return {
    agentKind: route.harness === 'claude' ? 'claude-code' : route.harness,
    model: route.model, providerId: route.providerId,
    ...(route.effort ? { effort: route.effort } : {}), fastMode: route.fastMode,
  };
}

export function createHostPeerInbox(ports: HostPeerInboxPorts) {
  const request: AccountPreferenceRequest = async (path, init) => {
    if (!ports.ready()) throw new AccountPreferenceError('UNAVAILABLE');
    return ports.request(path, init);
  };

  const holder = createPeerInboxHolder({
    host: {
      async send(input) {
        input.assertCurrent();
        const created = !input.targetSessionId;
        const sessionId = input.targetSessionId ?? ports.createId();
        if (created) {
          const route = input.route;
          if (!route) return { ok: false, errorCode: 'ROUTE_UNAVAILABLE' };
          await ports.createTask({
            id: sessionId, title: input.title, agentKind: route.agentKind, model: route.model,
            ...(route.providerId ? { providerId: route.providerId } : {}),
            ...(route.effort ? { effort: route.effort } : {}),
            ...(route.fastMode !== undefined ? { fastMode: route.fastMode } : {}),
            workspaceKind: 'dialogue', permissionMode: 'default', deferRuntimeStart: true,
          }, input.assertCurrent);
        }
        let result: Awaited<ReturnType<HostPeerInboxPorts['enqueue']>>;
        const discardUnsent = async () => {
          if (!created) return;
          try {
            input.assertCurrent();
            await ports.discardTask(sessionId, input.assertCurrent);
          } catch {}
        };
        try {
          input.assertCurrent();
          result = await ports.enqueue(sessionId, { clientId: input.clientId, text: input.message }, {
            sourcePlugin: input.sourcePlugin, peerInbox: input.peerInbox, firstInput: created,
          }, input.assertCurrent);
        } catch (error) {
          await discardUnsent();
          throw error;
        }
        if (result.ok) return { ok: true, targetSessionId: sessionId };
        await discardUnsent();
        return { ok: false, errorCode: result.errorCode };
      },
      isSessionUsable: sessionId => ports.isSessionUsable(sessionId),
      hasPendingInput: (sessionId, messageId, clientId, assertCurrent) => ports.hasPendingInput(sessionId, messageId, clientId, assertCurrent),
      defaultRoute: () => ports.defaultRoute(),
      taskTitle: name => ports.taskTitle(name),
      broadcast: () => ports.publishChanged(),
    },
    request,
    preferences: createAccountPreferences({ request, operationPrefix: 'peer-inbox' }),
    subscribePreferenceChanges: listener => ports.subscribePreferenceChanges(key => { if (ports.ready()) listener(key); }),
    bindTurnOutcome: sink => ports.bindTurnOutcome((...outcome) => ports.ready() ? sink(...outcome) : undefined),
    lifetime: () => ports.ready() ? ports.profileHoldGeneration() : null,
    ownerKey: () => ports.ownerKey(),
    localStateFile: () => ports.localStateFile(),
    deviceName: () => ports.deviceName(),
    warn: message => ports.warn(message),
  });

  function inbox(): PeerInbox | null {
    if (ports.ready()) return holder.inbox();
    holder.release();
    return null;
  }

  return {
    inbox,
    noteChanged: () => { inbox()?.noteChanged(); },
    release: holder.release,
    dispose: () => holder.dispose(),
  };
}

export type HostPeerInbox = ReturnType<typeof createHostPeerInbox>;
