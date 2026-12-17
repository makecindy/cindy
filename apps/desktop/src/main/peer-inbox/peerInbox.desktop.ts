import { randomUUID } from 'node:crypto';
import os from 'node:os';

import { peerSourcePlugin, type MessageSourcePlugin } from '@cindy/maker-shared/message-source';

import {
  createDesktopAccountPreferences,
  desktopAccountPreferenceChanges,
  requestDesktopChatAccount,
} from '../account-preferences/accountPreferences.desktop.js';
import { AccountPreferenceError } from '../account-preferences/accountPreferencesCore.js';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { createPeerInbox, PeerInboxError, type PeerInbox, type PeerInboxDelivery } from './peerInboxCore.js';
import { PEER_INBOX_LOCAL_STATE_FILE, readPeerInboxLocalState, writePeerInboxLocalState } from './peerInboxLocalStateCore.js';
import { PEER_INBOX_PREFERENCE_KEY } from '../../shared/peerInbox.js';
import { bindPeerInboxTurnOutcome } from './peerInboxTurn.js';

const log = createLogger('peer-inbox');

export interface DesktopPeerInboxRoute {
  agentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
  model: string;
  providerId?: string | null;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
}

export interface DesktopPeerInboxHost {
  send(input: {
    targetSessionId?: string;
    title?: string;
    message: string;
    clientId: string;
    sourcePlugin: MessageSourcePlugin;
    peerInbox: { messageId: string };
    route?: DesktopPeerInboxRoute;
  }): Promise<{ ok: true; targetSessionId: string } | { ok: false; errorCode: string }>;
  isSessionUsable(sessionId: string): Promise<boolean>;
  defaultRoute(): DesktopPeerInboxRoute | undefined;
  taskTitle(name: string): string;
  broadcast(): void;
}

let warned = new Set<string>();

function warnOnce(stage: string, error: unknown): void {
  const code = error instanceof PeerInboxError || error instanceof AccountPreferenceError ? error.code
    : error instanceof Error ? error.name : 'UNKNOWN';
  const key = `${stage}:${code}`;
  if (warned.has(key)) return;
  warned.add(key);
  if (warned.size > 64) warned = new Set([key]);
  log.warn(`Cindy message ${stage} failed (${code})`);
}

async function request(path: string, init: Parameters<typeof requestDesktopChatAccount>[1]): Promise<unknown> {
  try {
    return await requestDesktopChatAccount(path, init);
  } catch (error) {
    if (error instanceof AccountPreferenceError) throw new PeerInboxError(error.code, error.status);
    throw error;
  }
}

export function createDesktopPeerInboxHolder(host: DesktopPeerInboxHost) {
  let current: { owner: string; inbox: PeerInbox } | null = null;
  const preferences = createDesktopAccountPreferences('peer-inbox');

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
    const file = ownerScopedUserDataPath(PEER_INBOX_LOCAL_STATE_FILE);
    const isCurrent = () => current?.inbox === instance && activeOwnerScopeKey() === owner;
    const assertCurrent = () => { if (!isCurrent()) throw new PeerInboxError('OWNER_CHANGED'); };
    const instance: PeerInbox = createPeerInbox({
      request: (path, init) => request(path, {
        ...init, assertCurrent: () => { assertCurrent(); init.assertCurrent?.(); },
      }),
      readPreference: async key => {
        const result = await preferences.read(key, assertCurrent);
        assertCurrent();
        return result.value;
      },
      updatePreference: (key, update) => preferences.update(key, update, assertCurrent),
      deliver: input => isCurrent() ? deliver(input) : Promise.resolve({ ok: false as const, code: 'OWNER_CHANGED' }),
      isSessionUsable: sessionId => host.isSessionUsable(sessionId),
      readLocal: () => readPeerInboxLocalState(file),
      writeLocal: state => writePeerInboxLocalState(file, state, assertCurrent),
      deviceName: () => os.hostname().replace(/\.local$/i, ''),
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
    const owner = activeOwnerScopeKey();
    if (current?.owner !== owner) {
      current?.inbox.dispose();
      current = { owner, inbox: create(owner) };
      current.inbox.start();
    }
    return current.inbox;
  }

  const stopOutcome = bindPeerInboxTurnOutcome((messageId, _sessionId, outcome) => {
    void inbox().settle(messageId, outcome);
  });
  const stopPreferences = desktopAccountPreferenceChanges.subscribe(key => {
    if (key === PEER_INBOX_PREFERENCE_KEY) inbox().noteChanged();
  });

  readActiveInbox = inbox;
  return {
    inbox,
    noteChanged: () => inbox().noteChanged(),
    dispose: () => {
      stopOutcome();
      stopPreferences();
      current?.inbox.dispose();
      current = null;
      if (readActiveInbox === inbox) readActiveInbox = null;
    },
  };
}

let readActiveInbox: (() => PeerInbox) | null = null;

export function readDesktopPeerInbox(): PeerInbox | null {
  return readActiveInbox?.() ?? null;
}

export type DesktopPeerInboxHolder = ReturnType<typeof createDesktopPeerInboxHolder>;
