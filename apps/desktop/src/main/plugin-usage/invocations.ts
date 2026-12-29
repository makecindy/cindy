import { randomUUID } from 'node:crypto';
import type { PluginCallPurpose, PluginUsageSource } from '@cindy/plugin-protocol';
import type { PluginUsageEntryKind, PluginUsageOutcome } from '../../shared/pluginUsage.js';

export type PluginInvocationKind = PluginUsageEntryKind;

export interface PluginInvocationObserver {
  isCurrent(): boolean;
  accepted(id: string, kind: PluginInvocationKind, at: number): void;
  settled(id: string, outcome: PluginUsageOutcome): void;
}

export interface PluginInvocation {
  readonly id: string;
  readonly pluginId: string;
  readonly kind: PluginInvocationKind;
}

interface Entry extends PluginInvocation {
  scope: string;
  expiresAt: number;
  accepted: boolean;
  observer: PluginInvocationObserver | null;
  child?: InvocationSource;
}
export interface InvocationSource {
  id?: string;
  parentId?: string;
  operation?: string;
  sessionId?: string;
  origin?: PluginUsageSource;
  purpose?: PluginCallPurpose;
  marketOnly?: boolean;
  context?: unknown;
}

export interface ResolvedPluginInvocationScope {
  readonly scope: string;
  observe(source: InvocationSource): PluginInvocationObserver | null;
}

const LIFETIME_MS = 600_000;
const MAX_ENTRIES = 4096;
const invalid = (): never => { throw new Error('INVALID_INVOCATION'); };

export class PluginInvocations {
  private readonly entries = new Map<string, Entry>();
  private readonly pendingExecutions = new Map<string, Entry>();
  private readonly issued = new WeakMap<PluginInvocation, Entry>();
  private nextScopeSweep = 0;
  private readonly now: () => number;
  private readonly id: () => string;

  constructor(private readonly deps: {
    scope(pluginId: string): string | null;
    observe(pluginId: string, source: InvocationSource): PluginInvocationObserver | null;
    resolve?(pluginId: string): ResolvedPluginInvocationScope | null;
    now?: () => number;
    id?: () => string;
  }) {
    this.now = deps.now ?? Date.now;
    this.id = deps.id ?? randomUUID;
  }

  private resolve(pluginId: string): ResolvedPluginInvocationScope | null {
    if (this.deps.resolve) return this.deps.resolve(pluginId);
    const scope = this.deps.scope(pluginId);
    if (!scope) return null;
    return {
      scope,
      observe: source => this.deps.observe(pluginId, source),
    };
  }

  begin(pluginId: string, kind: PluginInvocationKind, source: InvocationSource = {}): PluginInvocation {
    const resolved = this.resolve(pluginId);
    if (!resolved) return invalid();
    const { scope } = resolved;
    if (source.parentId !== undefined) {
      const parent = this.current(source.parentId, pluginId, scope);
      if (!parent.accepted || source.id === parent.id) return invalid();
    }
    const id = source.id ?? this.id();
    const existing = this.entries.get(id) ?? this.pendingExecutions.get(id);
    if (existing) {
      const entry = this.current(id, pluginId, scope);
      if (entry.kind !== kind || entry.child?.parentId !== source.parentId) return invalid();
      return entry;
    }
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt > now) break;
      this.entries.delete(key);
    }
    if (this.entries.size + this.pendingExecutions.size >= MAX_ENTRIES && now >= this.nextScopeSweep) {
      this.nextScopeSweep = now + 1_000;
      const scopes = new Map<string, string | null>([[pluginId, scope]]);
      for (const store of [this.entries, this.pendingExecutions]) {
        for (const [key, entry] of store) {
          if (!scopes.has(entry.pluginId)) scopes.set(entry.pluginId, this.deps.scope(entry.pluginId));
          if (entry.expiresAt <= now || scopes.get(entry.pluginId) !== entry.scope) store.delete(key);
        }
      }
    }
    const entry: Entry = { id, pluginId, kind, scope, expiresAt: now + LIFETIME_MS,
      accepted: false, observer: source.parentId === undefined ? resolved.observe(source) : null,
      ...(source.parentId !== undefined ? { child: source } : {}) };
    if (kind === 'execution' && (entry.child || source.marketOnly || this.entries.size >= MAX_ENTRIES)) {
      for (const [key, pending] of this.pendingExecutions) {
        if (pending.expiresAt > now) break;
        this.pendingExecutions.delete(key);
      }
      if (this.pendingExecutions.size >= MAX_ENTRIES) {
        const oldest = this.pendingExecutions.values().next().value!;
        this.pendingExecutions.delete(oldest.id);
        this.issued.delete(oldest);
      }
      this.pendingExecutions.set(id, entry);
    } else if (!source.marketOnly && this.entries.size < MAX_ENTRIES) this.entries.set(id, entry);
    this.issued.set(entry, entry);
    return entry;
  }

  accept(invocation: PluginInvocation): void {
    const entry = this.issued.get(invocation);
    if (!entry) return invalid();
    this.acceptEntry(entry);
  }

  recordAccepted(pluginId: string, kind: PluginInvocationKind, source: InvocationSource): void {
    const resolved = this.resolve(pluginId);
    if (source.parentId !== undefined && (!resolved || !this.current(source.parentId, pluginId, resolved.scope).accepted ||
        source.id === source.parentId)) return invalid();
    if (!resolved) return;
    const observer = resolved.observe(source);
    if (observer?.isCurrent()) observer.accepted(source.id ?? this.id(), kind, this.now());
  }

  settle(invocation: PluginInvocation, outcome: PluginUsageOutcome): void {
    const entry = this.issued.get(invocation);
    if (!entry || entry.observer?.isCurrent() === false) return invalid();
    if (entry.accepted) entry.observer?.settled(entry.id, outcome);
  }

  prepareExecution(pluginId: string, id: string, parentId?: string, operation?: string, sessionId?: string): string {
    const entry = this.begin(pluginId, 'execution', { id, parentId, operation, sessionId });
    return parentId ?? entry.id;
  }

  acceptIdentity(pluginId: string, id: string, operationId = id): void {
    const entry = this.pendingExecutions.get(operationId) ?? this.entries.get(operationId);
    if (!entry || entry.kind !== 'execution' || entry.accepted) return;
    if (operationId !== id && entry.child?.parentId !== id) return invalid();
    if (entry.pluginId !== pluginId) return invalid();
    this.acceptEntry(entry);
  }

  invalidate(pluginId: string): void {
    for (const [id, entry] of this.pendingExecutions) if (entry.pluginId === pluginId) {
      this.pendingExecutions.delete(id);
      this.issued.delete(entry);
    }
    for (const [id, entry] of this.entries) if (entry.pluginId === pluginId) {
      this.entries.delete(id);
      this.issued.delete(entry);
    }
  }

  private acceptEntry(entry: Entry): void {
    if (entry.expiresAt <= this.now()) return invalid();
    const resolved = entry.child ? this.resolve(entry.pluginId) : null;
    const scope = entry.child ? resolved?.scope : this.deps.scope(entry.pluginId);
    if (entry.scope !== scope || entry.observer?.isCurrent() === false) return invalid();
    if (entry.accepted) return;
    if (entry.kind === 'execution') this.pendingExecutions.delete(entry.id);
    entry.accepted = true;
    if (entry.child && resolved) entry.observer = resolved.observe(entry.child);
    entry.observer?.accepted(entry.id, entry.kind, this.now());
  }

  private current(id: string, pluginId: string, scope: string): Entry {
    const entry = this.entries.get(id) ?? this.pendingExecutions.get(id);
    if (!entry || entry.pluginId !== pluginId || entry.expiresAt <= this.now() ||
      scope !== entry.scope || entry.observer?.isCurrent() === false) return invalid();
    return entry;
  }
}
