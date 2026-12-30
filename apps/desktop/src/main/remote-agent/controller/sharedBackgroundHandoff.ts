import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgentEvent } from '@cindy/maker-core';
import type { RemoteExecutor } from '../executor/executor.js';
import type { RemoteExecBackgroundNotifier } from './backgroundJobWakeup.js';

interface HeldCommands {
  executor: RemoteExecutor;
  notifier?: RemoteExecBackgroundNotifier;
  workingDir: string;
  share?: string;
  handoff: SharedCommandHandoff;
}

const held = new Map<string, HeldCommands>();
const closing = new AsyncLocalStorage<SharedCommandHandoff>();
let ownerGeneration = 0;

export function getHeldCommands(sessionId: string): RemoteExecutor | undefined {
  return held.get(sessionId)?.executor;
}

export async function discardHeldCommands(sessionId: string): Promise<void> {
  const source = held.get(sessionId);
  if (!source) return;
  held.delete(sessionId);
  source.notifier?.dispose();
  await source.executor.close();
}

export async function clearHeldCommandsForOwnerBoundary(): Promise<void> {
  ownerGeneration++;
  await Promise.all([...held.keys()].map(discardHeldCommands));
}

export function closingCommandHandoff(sessionId: string): SharedCommandHandoff | undefined {
  const handoff = closing.getStore();
  return handoff?.sessionId === sessionId && !held.has(sessionId) ? handoff : undefined;
}

export function retryHeldCommands(sessionId: string, workingDir: string, share?: string): SharedCommandHandoff | undefined {
  const source = held.get(sessionId);
  return source && source.workingDir === workingDir && source.share === share && source.handoff.released
    ? source.handoff : undefined;
}

export class SharedCommandHandoff {
  private readonly generation = ownerGeneration;
  private pending?: () => void;
  private finished = false;

  constructor(readonly sessionId: string, private readonly publish?: (event: AgentEvent) => void) {}

  publishHeldUpdate(executor: RemoteExecutor, event: AgentEvent): boolean {
    if (event.type !== 'agent_task_update' || held.get(this.sessionId)?.executor !== executor
      || this.generation !== ownerGeneration || !this.publish) return false;
    this.publish(event);
    return true;
  }

  get released(): boolean { return this.finished; }

  duringClose<T>(close: () => Promise<T>): Promise<T> {
    return closing.run(this, close);
  }

  hold(executor: RemoteExecutor, workingDir: string, notifier?: RemoteExecBackgroundNotifier, share?: string): boolean {
    if (this.finished || this.generation !== ownerGeneration || held.has(this.sessionId)) return false;
    held.set(this.sessionId, { executor, workingDir, notifier, share, handoff: this });
    return true;
  }

  prepare(executor: RemoteExecutor, workingDir: string, share: string | undefined,
    install: (notifier: RemoteExecBackgroundNotifier) => void): void {
    const source = held.get(this.sessionId);
    if (!source || source.handoff !== this) return;
    if (source.workingDir !== workingDir || source.share !== share) throw new Error('Shared command handoff target changed');
    this.pending = () => {
      if (held.get(this.sessionId) !== source) return;
      if (source.notifier) install(source.notifier);
      source.executor.transferBackgroundJobsTo(executor);
      held.delete(this.sessionId);
      void source.executor.close().catch(() => {});
    };
  }

  commit(): void {
    const transfer = this.pending;
    this.pending = undefined;
    transfer?.();
  }

  dispose(): void {
    this.finished = true;
    this.pending = undefined;
  }
}
