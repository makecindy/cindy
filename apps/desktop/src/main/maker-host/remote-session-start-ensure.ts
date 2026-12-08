import type { AgentKind } from '@cindy/maker-core';

export interface RemoteSessionStartEnsureResult {
  remoteCodexDaemonRebootstrapped?: true;
}

export type RemoteSessionStartEnsure = (params: {
  session?: { agentKind: AgentKind; remoteHostId: string | null } | null;
  createOpts?: unknown;
}) => Promise<void | RemoteSessionStartEnsureResult>;

let impl: RemoteSessionStartEnsure | null = null;

export function setRemoteSessionStartEnsure(fn: RemoteSessionStartEnsure): void {
  impl = fn;
}

export function getRemoteSessionStartEnsure(): RemoteSessionStartEnsure | null {
  return impl;
}

export type RemoteCodexLiveTurnChecker = (hostId: string) => boolean;

let liveTurnChecker: RemoteCodexLiveTurnChecker | null = null;

export function setRemoteCodexLiveTurnChecker(fn: RemoteCodexLiveTurnChecker): void {
  liveTurnChecker = fn;
}

export function getRemoteCodexLiveTurnChecker(): RemoteCodexLiveTurnChecker | null {
  return liveTurnChecker;
}

export type RemoteCcTurnSettledHandler = (sessionId: string) => void;

let ccTurnSettledHandler: RemoteCcTurnSettledHandler | null = null;

export function setRemoteCcTurnSettledHandler(fn: RemoteCcTurnSettledHandler): void {
  ccTurnSettledHandler = fn;
}

export function getRemoteCcTurnSettledHandler(): RemoteCcTurnSettledHandler | null {
  return ccTurnSettledHandler;
}

export type RemoteCcStaleQuery = (sessionId: string) => boolean;

let ccStaleQuery: RemoteCcStaleQuery | null = null;

export function setRemoteCcStaleQuery(fn: RemoteCcStaleQuery): void {
  ccStaleQuery = fn;
}

export function getRemoteCcStaleQuery(): RemoteCcStaleQuery | null {
  return ccStaleQuery;
}
