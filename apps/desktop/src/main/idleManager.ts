import { createLogger } from './logger';

const log = createLogger('idleManager');

interface IdleSessionState {
  sessionId: string;
  isTabVisible: boolean;
  hasPendingResult: boolean;
  lastResultTime: number | null;
  lastActivityTime: number | null;
  idleTimeoutId: ReturnType<typeof setTimeout> | null;
  isWarmingUp: boolean;
}

export interface IdleManagerConfig {
  name?: string;
  idleTimeoutMs?: number;
  onDisconnect: (sessionId: string) => Promise<void> | void;
  onWarmUp: (sessionId: string) => Promise<void>;
  hasActiveQuery: (sessionId: string) => boolean;
}

const DEFAULT_IDLE_TIMEOUT_MS = 900_000;

export class IdleManager {
  private sessions = new Map<string, IdleSessionState>();
  private config: Required<Omit<IdleManagerConfig, 'name'>> & { name: string };
  private tag: string;

  constructor(config: IdleManagerConfig) {
    const name = config.name ?? 'session';
    this.tag = `[IdleManager:${name}]`;
    this.config = {
      name,
      idleTimeoutMs: config.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
      onDisconnect: config.onDisconnect,
      onWarmUp: config.onWarmUp,
      hasActiveQuery: config.hasActiveQuery,
    };
    log.info(`${this.tag} Initialized with ${this.config.idleTimeoutMs / 1000}s timeout`);
  }

  private devLog(action: string, sessionId?: string, detail?: unknown): void {
    const sid = sessionId ? ` [${sessionId.slice(0, 8)}]` : '';
    if (detail !== undefined) {
      log.debug(`${this.tag} dev${sid} ${action}`, detail);
    } else {
      log.debug(`${this.tag} dev${sid} ${action}`);
    }
  }

  registerSession(sessionId: string): void {
    if (!this.sessions.has(sessionId)) {
      this.sessions.set(sessionId, {
        sessionId,
        isTabVisible: true,
        hasPendingResult: false,
        lastResultTime: null,
        lastActivityTime: null,
        idleTimeoutId: null,
        isWarmingUp: false,
      });
      this.devLog(`register (initial visible=true)`, sessionId);
    }
  }

  unregisterSession(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (state?.idleTimeoutId) {
      this.devLog(`unregister (clearing pending idle timeout)`, sessionId);
      clearTimeout(state.idleTimeoutId);
    } else if (state) {
      this.devLog(`unregister`, sessionId);
    }
    this.sessions.delete(sessionId);
  }

  onTurnComplete(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    state.hasPendingResult = true;
    state.lastResultTime = Date.now();
    this.devLog(`onTurnComplete (visible=${state.isTabVisible}${state.isTabVisible ? ', skipping idle timer' : ', will start idle timer'})`, sessionId);
    if (!state.isTabVisible) {
      this.startIdleTimeout(sessionId);
    }
  }

  onActivity(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (state) {
      state.lastActivityTime = Date.now();
    }
  }

  onMessageSent(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    if (state.idleTimeoutId) {
      this.devLog(`onMessageSent (cancelling pending idle timeout)`, sessionId);
    }
    this.clearIdleTimeout(sessionId);
    state.hasPendingResult = false;
    state.lastResultTime = null;
  }

  onVisibilityChange(sessionId: string, visible: boolean): void {
    const state = this.sessions.get(sessionId);
    if (!state) return;

    const wasVisible = state.isTabVisible;
    state.isTabVisible = visible;

    if (wasVisible !== visible) {
      this.devLog(`onVisibilityChange ${wasVisible} -> ${visible}`, sessionId);
    }

    if (visible && !wasVisible) {
      this.clearIdleTimeout(sessionId);
      const hasQuery = this.config.hasActiveQuery(sessionId);
      if (!hasQuery && !state.isWarmingUp) {
        state.isWarmingUp = true;
        this.devLog(`triggering warm (no active query)`, sessionId);
        log.debug(`${this.tag} Warming session ${sessionId}`);
        this.config.onWarmUp(sessionId)
          .catch((err) => log.error(`${this.tag} Failed to warm ${sessionId}:`, err))
          .finally(() => {
            state.isWarmingUp = false;
            this.devLog(`warm finished`, sessionId);
          });
      } else {
        this.devLog(`became visible (hasQuery=${hasQuery}, isWarmingUp=${state.isWarmingUp}, no warm needed)`, sessionId);
      }
    } else if (!visible && wasVisible) {
      if (state.hasPendingResult) {
        this.devLog(`became hidden with pending result -> start idle timer`, sessionId);
        this.startIdleTimeout(sessionId);
      } else {
        this.devLog(`became hidden (no pending result, no idle timer)`, sessionId);
      }
    }
  }

  getState(sessionId: string): IdleSessionState | undefined {
    return this.sessions.get(sessionId);
  }

  getTimeoutMs(): number {
    return this.config.idleTimeoutMs;
  }

  destroy(): void {
    for (const [, state] of this.sessions) {
      if (state.idleTimeoutId) clearTimeout(state.idleTimeoutId);
    }
    this.sessions.clear();
    log.info(`${this.tag} Destroyed`);
  }

  private startIdleTimeout(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (!state) return;

    this.clearIdleTimeout(sessionId);

    if (!this.config.hasActiveQuery(sessionId)) return;

    const ms = this.config.idleTimeoutMs;
    log.debug(`${this.tag} Starting idle timeout for ${sessionId}: ${ms / 1000}s`);

    state.lastActivityTime = null;
    this.scheduleIdleTimeout(state, ms);
  }

  private scheduleIdleTimeout(state: IdleSessionState, ms: number): void {
    const { sessionId } = state;

    state.idleTimeoutId = setTimeout(async () => {
      state.idleTimeoutId = null;

      if (state.isTabVisible) {
        this.devLog(`idle timer fired but tab now visible -> abort`, sessionId);
        return;
      }

      if (!this.config.hasActiveQuery(sessionId)) {
        this.devLog(`idle timer fired but no active query -> no-op`, sessionId);
        return;
      }

      if (state.lastActivityTime !== null) {
        const remaining = this.config.idleTimeoutMs - (Date.now() - state.lastActivityTime);
        state.lastActivityTime = null;
        if (remaining > 0) {
          log.debug(`${this.tag} Activity during idle window for ${sessionId}, extending ${Math.round(remaining / 1000)}s`);
          this.scheduleIdleTimeout(state, remaining);
          return;
        }
      }

      log.debug(`${this.tag} Idle timeout reached, disconnecting ${sessionId}`);
      this.devLog(`disconnecting (calling onDisconnect → pauseSession)`, sessionId);
      try {
        await this.config.onDisconnect(sessionId);
        this.devLog(`disconnect complete`, sessionId);
      } catch (err) {
        log.error(`${this.tag} Failed to disconnect ${sessionId}:`, err);
      }

      state.hasPendingResult = false;
    }, ms);
  }

  private clearIdleTimeout(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (state?.idleTimeoutId) {
      clearTimeout(state.idleTimeoutId);
      state.idleTimeoutId = null;
    }
  }
}
