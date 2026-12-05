import { randomUUID } from 'node:crypto';
import type { PluginUsageSource } from '@cindy/plugin-protocol';
import type { PluginUsageEntryKind, PluginUsageOutcome } from '../../shared/pluginUsage.js';

export type PluginInvocationKind = PluginUsageEntryKind;

export interface PluginInvocationObserver {
  isCurrent(): boolean;
  accepted(id: string, kind: PluginInvocationKind, at: number): void;
  settled(id: string, outcome: PluginUsageOutcome): void;
}

/** Host-only correlation. An invocation is never an execution permission. */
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
}
export interface InvocationSource {
  id?: string;
  parentId?: string;
  operation?: string;
  sessionId?: string;
  origin?: PluginUsageSource;
  /** Optional host-side context passed through to observe() without bypassing scope verification. */
  context?: unknown;
}

export interface ResolvedPluginInvocationScope {
  readonly scope: string;
  observe(source: InvocationSource): PluginInvocationObserver | null;
}

const LIFETIME_MS = 600_000;
const MAX_ENTRIES = 4096;
const invalid = (): never => { throw new Error('INVALID_INVOCATION'); };

/**
 * One registry per Host owner epoch. Only real Host entry points call begin/accept;
 * plugins can reference an already accepted parent, never mint or increment one.
 */
export class PluginInvocations {
  private readonly entries = new Map<string, Entry>();
  private readonly issued = new WeakMap<PluginInvocation, Entry>();
  private readonly now: () => number;
  private readonly id: () => string;

  constructor(private readonly deps: {
    scope(pluginId: string): string | null;
    observe(pluginId: string, source: InvocationSource): PluginInvocationObserver | null;
    /** Optional fused live verification so begin/recordAccepted verify once and share with observe. */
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
    if (source.parentId !== undefined) {
      const parent = this.current(source.parentId, pluginId);
      if (!parent.accepted) return invalid();
      return parent;
    }
    const resolved = this.resolve(pluginId);
    if (!resolved) return invalid();
    const { scope } = resolved;
    const id = source.id ?? this.id();
    const existing = this.entries.get(id);
    if (existing) {
      const entry = this.current(id, pluginId, scope);
      if (entry.kind !== kind) return invalid();
      return entry;
    }
    const now = this.now();
    // Entries are inserted with constant LIFETIME_MS, so oldest entries sit at the
    // Map head in monotonic-clock order. Pop expired head entries in amortized O(1)
    // instead of scanning all live entries on every begin(); any stale entry looked
    // up later is still rejected by current(). Only when at capacity do we sweep the
    // full map (expired + stale scopes, deduplicated per pluginId).
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt > now) break;
      this.entries.delete(key);
    }
    if (this.entries.size >= MAX_ENTRIES) {
      const scopes = new Map<string, string | null>([[pluginId, scope]]);
      for (const [key, entry] of this.entries) {
        if (entry.expiresAt <= now) {
          this.entries.delete(key);
          continue;
        }
        let currentScope: string | null;
        if (scopes.has(entry.pluginId)) {
          currentScope = scopes.get(entry.pluginId) ?? null;
        } else {
          currentScope = this.deps.scope(entry.pluginId);
          scopes.set(entry.pluginId, currentScope);
        }
        if (currentScope !== entry.scope) this.entries.delete(key);
      }
    }
    // Statistical bookkeeping must stay bounded. Old confirmed entries can no
    // longer be used as parents after eviction; they never become new events.
    if (this.entries.size >= MAX_ENTRIES) throw new Error('INVOCATION_LIMIT');
    const entry: Entry = { id, pluginId, kind, scope, expiresAt: now + LIFETIME_MS,
      accepted: false, observer: resolved.observe(source) };
    this.entries.set(id, entry);
    this.issued.set(entry, entry);
    return entry;
  }

  accept(invocation: PluginInvocation): void {
    const entry = this.current(invocation.id, invocation.pluginId);
    if (entry !== invocation) return invalid();
    this.acceptEntry(entry);
  }

  /** A one-shot Host acceptance needs no live parent-correlation slot of its own. */
  recordAccepted(pluginId: string, kind: PluginInvocationKind, source: InvocationSource): void {
    if (source.parentId !== undefined) {
      if (!this.current(source.parentId, pluginId).accepted) return invalid();
      return;
    }
    const resolved = this.resolve(pluginId);
    if (!resolved) return;
    const observer = resolved.observe(source);
    if (observer?.isCurrent()) observer.accepted(source.id ?? this.id(), kind, this.now());
  }

  settle(invocation: PluginInvocation, outcome: PluginUsageOutcome): void {
    // Expiring parent correlation must not discard a long-running tool's result.
    // Only the original Host-held token can settle, in its original owner scope.
    const entry = this.issued.get(invocation);
    // Disabling the plugin blocks new calls, but its already accepted tool must
    // still record cancellation. The frozen observer checks owner/history scope.
    if (!entry || entry.observer?.isCurrent() === false) return invalid();
    if (entry.accepted) entry.observer?.settled(entry.id, outcome);
  }

  /** Only Host execution services call this after confirming their side effect. */
  acceptIdentity(pluginId: string, id: string): void {
    this.acceptEntry(this.current(id, pluginId));
  }

  invalidate(pluginId: string): void {
    for (const [id, entry] of this.entries) if (entry.pluginId === pluginId) {
      this.entries.delete(id);
      this.issued.delete(entry);
    }
  }

  private acceptEntry(entry: Entry): void {
    if (entry.accepted) return;
    entry.accepted = true;
    entry.observer?.accepted(entry.id, entry.kind, this.now());
  }

  private current(id: string, pluginId: string, resolvedScope?: string | null): Entry {
    const entry = this.entries.get(id);
    const scope = resolvedScope !== undefined ? resolvedScope : this.deps.scope(pluginId);
    if (!entry || entry.pluginId !== pluginId || entry.expiresAt <= this.now() ||
      scope !== entry.scope || entry.observer?.isCurrent() === false) return invalid();
    return entry;
  }
}
