import type { RemoteHost } from '@cindy/maker-remote-ssh';

import { ensureRemoteCodexMcpBridge, type RemoteMcpBridgeEndpoint } from '../remote-ssh/codex-remote-mcp.js';

export interface RemoteCodexMcpRecoveryDeps {
  listRemoteCodexHostIds: () => string[];
  getReadyHost: (hostId: string) => RemoteHost | null;
  ensureBridgeStarted: () => Promise<RemoteMcpBridgeEndpoint | null>;
  getLiveTurnChecker: () => ((hostId: string) => boolean) | null;
  isCollabEnabled: () => boolean;
  isMakerMemoryEnabled: () => boolean;
  detachRemoteCodexSessionsOnHost: (hostId: string) => void;
  log: { warn: (msg: string, meta?: Record<string, unknown>) => void };
}

export function refreshRemoteCodexMcpAfterBridgeRecreate(deps: RemoteCodexMcpRecoveryDeps): void {
  const liveTurnChecker = deps.getLiveTurnChecker();
  if (!liveTurnChecker) return;
  for (const hostId of deps.listRemoteCodexHostIds()) {
    const host = deps.getReadyHost(hostId);
    if (!host) continue;
    void ensureRemoteCodexMcpBridge(host, {
      ensureBridgeStarted: deps.ensureBridgeStarted,
      hasLiveTurnOnHost: liveTurnChecker,
      isCollabEnabled: deps.isCollabEnabled,
      isMakerMemoryEnabled: deps.isMakerMemoryEnabled,
    }).then((result) => {
      if (!result.ok) {
        deps.log.warn('remote MCP recovery after bridge recreate failed', {
          hostId,
          reason: result.reason,
        });
        return;
      }
      if (result.daemonRebootstrapped && !liveTurnChecker(hostId)) {
        deps.detachRemoteCodexSessionsOnHost(hostId);
      }
    }).catch((err) => {
      deps.log.warn('remote MCP recovery after bridge recreate threw', {
        hostId,
        reason: err instanceof Error ? err.message : String(err),
      });
    });
  }
}

export interface RemoteCcSessionLike {
  id: string;
  remoteHostId: string | null;
  isTurnRunning: () => boolean;
  detach: () => Promise<void>;
}

export interface RemoteCcInvalidationDeps {
  listRemoteCcSessions: () => RemoteCcSessionLike[];
  clearFreshMark: (sessionId: string) => void;
  log: { warn: (msg: string, meta?: Record<string, unknown>) => void };
}

export function invalidateRemoteCcQueriesForMcpGenerationChange(
  deps: RemoteCcInvalidationDeps,
  opts: { hostId?: string; reason: string },
): void {
  for (const s of deps.listRemoteCcSessions()) {
    if (!s.remoteHostId) continue;
    if (opts.hostId && s.remoteHostId !== opts.hostId) continue;
    deps.clearFreshMark(s.id);
    if (s.isTurnRunning()) continue;
    void s.detach().catch((err) => {
      deps.log.warn('remote CC query detach after MCP generation change failed', {
        sessionId: s.id,
        reason: opts.reason,
        message: err instanceof Error ? err.message : String(err),
      });
    });
  }
}

export interface RemoteCcTurnSettledDeps {
  getSession: (sessionId: string) => RemoteCcSessionLike | null;
  hasStaleMark: (sessionId: string) => boolean;
  log: { warn: (msg: string, meta?: Record<string, unknown>) => void };
}

export function maybeDetachStaleRemoteCcQuery(deps: RemoteCcTurnSettledDeps, sessionId: string): void {
  const s = deps.getSession(sessionId);
  if (!s || !s.remoteHostId) return;
  if (!deps.hasStaleMark(sessionId)) return;
  if (s.isTurnRunning()) return;
  void s.detach().catch((err) => {
    deps.log.warn('remote CC stale query detach on turn settled failed', {
      sessionId,
      message: err instanceof Error ? err.message : String(err),
    });
  });
}

