import type { CreateSessionOptions, Maker, Session, UserMessage } from '@cindy/maker-core';
import type { LocalAppToolPolicy } from '../../shared/localAgent.js';

export const localAgentPermissionMode = 'bypassPermissions';

export interface LocalAgentVisibleSessionHost {
  released(sessionId: string): void;
  dispatch?(session: Session, send: (beforeStart: () => Promise<void>) => ReturnType<Session['send']>): ReturnType<Session['send']>;
  open(options: CreateSessionOptions): Promise<Session>;
  persistInput(
    sessionId: string,
    message: UserMessage,
    clientId: string,
    assertCurrent: () => void,
    source: { pluginId: string; name: string },
    originalImage?: (block: object) => Buffer | undefined,
  ): Promise<void>;
  close(sessionId: string, session: Session): Promise<void>;
}

let createHost: ((maker: Maker) => LocalAgentVisibleSessionHost) | undefined;

const externalRuntimes = new Map<string, {
  toolPolicy: LocalAppToolPolicy;
  close(sendLockHeld: boolean): Promise<void>;
}>();

export function localAppToolPolicy(sessionId: string): LocalAppToolPolicy | null {
  return externalRuntimes.get(sessionId)?.toolPolicy ?? null;
}

export function hasLocalAgentVisibleRuntime(sessionId: string): boolean {
  return externalRuntimes.has(sessionId);
}

export function registerLocalAgentVisibleRuntime(
  sessionId: string,
  toolPolicy: LocalAppToolPolicy,
  close: (sendLockHeld: boolean) => Promise<void>,
  released: (sessionId: string) => void,
): () => void {
  const runtime = { toolPolicy, close };
  externalRuntimes.set(sessionId, runtime);
  return () => {
    if (externalRuntimes.get(sessionId) !== runtime) return;
    externalRuntimes.delete(sessionId);
    released(sessionId);
  };
}

export async function takeOverLocalAgentVisibleSession(
  sessionId: string,
  sendLockHeld = false,
): Promise<void> {
  await externalRuntimes.get(sessionId)?.close(sendLockHeld);
}

export function installLocalAgentVisibleSessionHost(
  factory: (maker: Maker) => LocalAgentVisibleSessionHost,
): void {
  createHost = factory;
}

export function localAgentVisibleSessionHost(
  maker: Maker,
): LocalAgentVisibleSessionHost | undefined {
  return createHost?.(maker);
}
