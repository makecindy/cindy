export type GhostSetupChangeSource =
  | 'oauth'
  | 'kv'
  | 'secret'
  | 'connection'
  | 'manifest'
  | 'host_config'
  | 'workdir_policy'
  | 'focus';

export interface GhostSetupChangeEvent {
  ghostId: string;
  source: GhostSetupChangeSource;
  ref?: string;
  revision: number;
}

export type GhostSetupChangeListener = (event: GhostSetupChangeEvent) => void;

export class GhostSetupChangeBus {
  private readonly revisions = new Map<string, number>();
  private readonly listeners = new Map<string, Set<GhostSetupChangeListener>>();
  private readonly anyListeners = new Set<GhostSetupChangeListener>();

  constructor(
    private readonly logger?: {
      warn: (message: string, context?: Record<string, unknown>) => void;
    },
  ) {}

  currentRevision(ghostId: string): number {
    return this.revisions.get(ghostId) ?? 0;
  }

  emit(
    ghostId: string,
    change: { source: GhostSetupChangeSource; ref?: string },
  ): GhostSetupChangeEvent {
    const event: GhostSetupChangeEvent = {
      ghostId,
      source: change.source,
      ...(change.ref ? { ref: change.ref } : {}),
      revision: this.currentRevision(ghostId) + 1,
    };
    this.revisions.set(ghostId, event.revision);
    this.notify(event);
    return event;
  }

  wake(
    ghostId: string,
    change: { source: GhostSetupChangeSource; ref?: string },
  ): GhostSetupChangeEvent {
    const event: GhostSetupChangeEvent = {
      ghostId,
      source: change.source,
      ...(change.ref ? { ref: change.ref } : {}),
      revision: this.currentRevision(ghostId),
    };
    this.notify(event);
    return event;
  }

  emitAll(change: { source: GhostSetupChangeSource; ref?: string }): GhostSetupChangeEvent[] {
    return Array.from(this.listeners.keys()).map((ghostId) => this.emit(ghostId, change));
  }

  subscribe(ghostId: string, listener: GhostSetupChangeListener): () => void {
    let listeners = this.listeners.get(ghostId);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(ghostId, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners?.delete(listener);
      if (listeners?.size === 0) this.listeners.delete(ghostId);
    };
  }

  subscribeAny(listener: GhostSetupChangeListener): () => void {
    this.anyListeners.add(listener);
    return () => {
      this.anyListeners.delete(listener);
    };
  }

  private notify(event: GhostSetupChangeEvent): void {
    for (const listener of this.listeners.get(event.ghostId) ?? []) {
      try {
        listener(event);
      } catch (error) {
        this.logger?.warn('ghost setup change listener failed', {
          ghostId: event.ghostId,
          source: event.source,
          revision: event.revision,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    for (const listener of this.anyListeners) {
      try {
        listener(event);
      } catch (error) {
        this.logger?.warn('ghost setup global change listener failed', {
          ghostId: event.ghostId,
          source: event.source,
          revision: event.revision,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}

const ghostSetupChangeBus = new GhostSetupChangeBus();

export function getGhostSetupChangeBus(): GhostSetupChangeBus {
  return ghostSetupChangeBus;
}
