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
    peerInbox: { messageId: string };
    route?: PeerInboxRoute;
  }): Promise<{ ok: true; targetSessionId: string } | { ok: false; errorCode: string }>;
  isSessionUsable(sessionId: string): Promise<boolean>;
  defaultRoute(): PeerInboxRoute | undefined;
  taskTitle(name: string): string;
  broadcast(): void;
}

export interface PeerInboxHolderPorts {
  host: PeerInboxHost;
  request: AccountPreferenceRequest;
  preferences: AccountPreferences;
  subscribePreferenceChanges(listener: (key: string) => void): () => void;
  bindTurnOutcome(sink: (messageId: string, sessionId: string, outcome: PeerInboxOutcome) => void): () => void;
  ownerKey(): string;
  localStateFile(): string;
  deviceName(): string;
  warn(message: string): void;
}

export function createPeerInboxHolder(ports: PeerInboxHolderPorts) {
  const { host } = ports;
  let current: { owner: string; inbox: PeerInbox } | null = null;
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
      return await ports.request(path, init);
    } catch (error) {
      if (error instanceof AccountPreferenceError) throw new PeerInboxError(error.code, error.status);
      throw error;
    }
  }

  async function deliver(input: PeerInboxDelivery) {
    const route = input.sessionId ? undefined : host.defaultRoute();
    if (!input.sessionId && !route) return { ok: false as const, code: 'ROUTE_UNAVAILABLE' };
    const result = await host.send({
      ...(input.sessionId ? { targetSessionId: input.sessionId } : { route, title: host.taskTitle(input.peer.name) }),
      message: input.text,
      clientId: `peer-inbox:${input.messageId}`,
      sourcePlugin: peerSourcePlugin(input.peer.id, input.peer.name, input.continuation),
      peerInbox: { messageId: input.messageId },
    });
    return result.ok ? { ok: true as const, sessionId: result.targetSessionId } : { ok: false as const, code: result.errorCode };
  }

  function create(owner: string): PeerInbox {
    const file = ports.localStateFile();
    const isCurrent = () => current?.inbox === instance && ports.ownerKey() === owner;
    const assertCurrent = () => { if (!isCurrent()) throw new PeerInboxError('OWNER_CHANGED'); };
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
      deliver: input => isCurrent() ? deliver(input) : Promise.resolve({ ok: false as const, code: 'OWNER_CHANGED' }),
      isSessionUsable: sessionId => host.isSessionUsable(sessionId),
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
    if (current?.owner !== owner) {
      current?.inbox.dispose();
      current = { owner, inbox: create(owner) };
      current.inbox.start();
    }
    return current.inbox;
  }

  function release(): void {
    current?.inbox.dispose();
    current = null;
  }

  const stopOutcome = ports.bindTurnOutcome((messageId, _sessionId, outcome) => {
    void inbox().settle(messageId, outcome);
  });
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
