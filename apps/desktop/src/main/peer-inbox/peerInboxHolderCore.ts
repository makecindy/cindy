import { randomUUID } from 'node:crypto';

import { peerSourcePlugin, type MessageSourcePlugin } from '@cindy/maker-shared/message-source';

import {
  AccountPreferenceError,
  type AccountPreferenceRequest,
  type AccountPreferences,
} from '../account-preferences/accountPreferencesCore.js';
import { PEER_INBOX_PREFERENCE_KEY } from '../../shared/peerInbox.js';
import {
  createPeerInbox, PeerInboxError, type PeerInbox, type PeerInboxDelivery, type PeerInboxOutcome,
} from './peerInboxCore.js';
import { readPeerInboxLocalState, writePeerInboxLocalState } from './peerInboxLocalStateCore.js';

export interface PeerInboxRoute {
  agentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
  model: string;
  providerId?: string | null;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
}

export interface PeerInboxHost {
  send(input: {
    targetSessionId?: string;
    title?: string;
    message: string;
    clientId: string;
    sourcePlugin: MessageSourcePlugin;
    peerInbox: { messageId: string; claimClientId: string };
    route?: PeerInboxRoute;
    assertCurrent(): void;
  }): Promise<{ ok: true; targetSessionId: string } | { ok: false; errorCode: string }>;
  isSessionUsable(sessionId: string): Promise<boolean>;
  hasPendingInput(sessionId: string, messageId: string, clientId: string | undefined, assertCurrent: () => void): Promise<boolean>;
  defaultRoute(): PeerInboxRoute | undefined;
  taskTitle(name: string): string;
  broadcast(): void;
}

export interface PeerInboxHolderPorts {
  host: PeerInboxHost;
  request: AccountPreferenceRequest;
  preferences: AccountPreferences;
  subscribePreferenceChanges(listener: (key: string) => void): () => void;
  bindTurnOutcome(sink: (messageId: string, sessionId: string, outcome: PeerInboxOutcome, clientId?: string) => Promise<void> | undefined): () => void;
  ownerKey(): string;
  lifetime?(): number | null;
  localStateFile(): string;
  deviceName(): string;
  warn(message: string): void;
}

export function createPeerInboxHolder(ports: PeerInboxHolderPorts) {
  const { host } = ports;
  let current: { owner: string; lifetime: number | null | undefined; inbox: PeerInbox } | null = null;
  let warned = new Set<string>();

  function warnOnce(stage: string, error: unknown): void {
    const code = error instanceof PeerInboxError || error instanceof AccountPreferenceError ? error.code
      : error instanceof Error ? error.name : 'UNKNOWN';
    const key = `${stage}:${code}`;
    if (warned.has(key)) return;
    warned.add(key);
    if (warned.size > 64) warned = new Set([key]);
    ports.warn(`Cindy message ${stage} failed (${code})`);
  }

  async function request(path: string, init: Parameters<AccountPreferenceRequest>[1]): Promise<unknown> {
    try {
      init.assertCurrent?.();
      const value = await ports.request(path, init);
      init.assertCurrent?.();
      return value;
    } catch (error) {
      if (error instanceof AccountPreferenceError) throw new PeerInboxError(error.code, error.status);
      throw error;
    }
  }

  async function deliver(input: PeerInboxDelivery, assertCurrent: () => void) {
    const route = input.sessionId ? undefined : host.defaultRoute();
    if (!input.sessionId && !route) return { ok: false as const, code: 'ROUTE_UNAVAILABLE' };
    const peerName = input.peer.enterpriseName?.trim() || input.peer.name;
    const result = await host.send({
      ...(input.sessionId ? { targetSessionId: input.sessionId } : { route, title: host.taskTitle(peerName) }),
      message: input.text,
      clientId: input.clientId,
      sourcePlugin: peerSourcePlugin(input.peer.id, peerName, input.continuation),
      peerInbox: { messageId: input.messageId, claimClientId: input.clientId },
      assertCurrent,
    });
    return result.ok ? { ok: true as const, sessionId: result.targetSessionId } : { ok: false as const, code: result.errorCode };
  }

  function create(owner: string, lifetime: number | null | undefined): PeerInbox {
    const file = ports.localStateFile();
    const isCurrent = () => current?.inbox === instance && ports.ownerKey() === owner
      && lifetime !== null && ports.lifetime?.() === lifetime;
    const assertCurrent = () => {
      if (isCurrent()) return;
      throw new PeerInboxError(ports.lifetime?.() === null ? 'UNAVAILABLE' : 'OWNER_CHANGED');
    };
    const instance: PeerInbox = createPeerInbox({
      request: (path, init) => request(path, {
        ...init, assertCurrent: () => { assertCurrent(); init.assertCurrent?.(); },
      }),
      readPreference: async key => {
        const result = await ports.preferences.read(key, assertCurrent);
        assertCurrent();
        return result.value;
      },
      updatePreference: (key, update) => ports.preferences.update(key, update, assertCurrent),
      deliver: input => isCurrent() ? deliver(input, assertCurrent) : Promise.resolve({ ok: false as const, code: 'OWNER_CHANGED' }),
      isSessionUsable: sessionId => host.isSessionUsable(sessionId),
      hasPendingInput: async (sessionId, messageId, clientId) => {
        assertCurrent();
        const pending = await host.hasPendingInput(sessionId, messageId, clientId, assertCurrent);
        assertCurrent();
        return pending;
      },
      readLocal: () => readPeerInboxLocalState(file),
      writeLocal: state => writePeerInboxLocalState(file, state, assertCurrent),
      deviceName: () => ports.deviceName(),
      now: () => Date.now(),
      createId: () => `peer-inbox.${randomUUID()}`,
      setTimer: (run, ms) => {
        const timer = setInterval(run, ms);
        timer.unref?.();
        return () => clearInterval(timer);
      },
      notifyChanged: () => { if (isCurrent()) host.broadcast(); },
      warn: warnOnce,
    });
    return instance;
  }

  function inbox(): PeerInbox {
    const owner = ports.ownerKey();
    const lifetime = ports.lifetime?.();
    if (current?.owner !== owner || current.lifetime !== lifetime) {
      current?.inbox.dispose();
      current = { owner, lifetime, inbox: create(owner, lifetime) };
      current.inbox.start();
    }
    return current.inbox;
  }

  function release(): void {
    current?.inbox.dispose();
    current = null;
  }

  const stopOutcome = ports.bindTurnOutcome((messageId, _sessionId, outcome, clientId) => inbox().settle(messageId, outcome, clientId));
  const stopPreferences = ports.subscribePreferenceChanges(key => {
    if (key === PEER_INBOX_PREFERENCE_KEY) inbox().noteChanged();
  });

  return {
    inbox,
    noteChanged: () => inbox().noteChanged(),
    release,
    dispose: () => {
      stopOutcome();
      stopPreferences();
      release();
    },
  };
}

export type PeerInboxHolder = ReturnType<typeof createPeerInboxHolder>;
