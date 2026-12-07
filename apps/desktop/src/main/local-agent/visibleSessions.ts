import type { CreateSessionOptions, Maker, Session, UserMessage } from '@cindy/maker-core';

export interface LocalAgentVisibleSessionHost {
  open(options: CreateSessionOptions): Promise<Session>;
  persistInput(
    sessionId: string,
    message: UserMessage,
    clientId: string,
    assertCurrent: () => void,
    source: { pluginId: string; name: string },
  ): Promise<void>;
  close(sessionId: string, session: Session): Promise<void>;
}

let createHost: ((maker: Maker) => LocalAgentVisibleSessionHost) | undefined;

const externalRuntimes = new Map<string, (sendLockHeld: boolean) => Promise<void>>();

export function hasLocalAgentVisibleRuntime(sessionId: string): boolean {
  return externalRuntimes.has(sessionId);
}

export function registerLocalAgentVisibleRuntime(
  sessionId: string,
  close: (sendLockHeld: boolean) => Promise<void>,
): () => void {
  externalRuntimes.set(sessionId, close);
  return () => {
    if (externalRuntimes.get(sessionId) === close) externalRuntimes.delete(sessionId);
  };
}

export async function takeOverLocalAgentVisibleSession(
  sessionId: string,
  sendLockHeld = false,
): Promise<void> {
  await externalRuntimes.get(sessionId)?.(sendLockHeld);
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
