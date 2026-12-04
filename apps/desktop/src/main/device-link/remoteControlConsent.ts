import { randomUUID } from 'node:crypto';
import { isCindyApp } from '@cindy/maker-shared/device-list';

export const REMOTE_CONTROL_CONSENT_CHANNEL = 'device-link:remote-control-consent';
const TTL = 45_000;
export type ConsentResult = 'enabled' | 'declined' | 'expired' | 'unavailable' | 'busy' | 'failed' | 'no_response';
export interface ConsentAuthVersion {
  /** Monotonic global remote-control revocation version (bumps on every local/external disable). */
  control: number;
  /** Monotonic per-peer revocation version (includes floor when evicted from bounded table). */
  device: number;
}
interface Deps {
  scope(): unknown;
  eligible(peer: string): boolean;
  /** Optional composite authorization/revocation version; bumps expire older pending consent state. */
  authVersion?(peer: string): ConsentAuthVersion;
  /** UX routing only: these dialogs are implemented by Cindy, not other Apps. */
  app?(peer: string): string | undefined;
  enabled(): boolean;
  send(peer: string, frame: unknown): void;
  prompt(peer: string, purpose: string, signal: AbortSignal): Promise<boolean>;
  enable(assertCurrent: () => void): Promise<void>;
}

/** Remote text is one bounded line; it cannot add apparent dialog sections or bidi controls. */
export function consentDisplayText(value: string): string {
  const text = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/gu, ' ').trim();
  const characters = Array.from(text);
  return characters.length > 200 ? characters.slice(0, 200).join('') + '…' : text;
}

export function consentDeviceName(name: string | undefined, deviceId: string): string {
  return consentDisplayText(name ?? '') || deviceId.slice(0, 8);
}

/** A request can only show a local dialog. No remote frame can grant permission.
 * Pending state is scoped to this connection/account and is discarded on teardown.
 */
export class RemoteControlConsent {
  private outgoing = new Map<
    string,
    {
      peer: string;
      scope: unknown;
      authVersion: ConsentAuthVersion | undefined;
      finish(result: ConsentResult): void;
    }
  >();
  private incoming: {
    peer: string;
    id: string;
    authVersion: ConsentAuthVersion | undefined;
    abort: AbortController;
  } | null = null;
  private seen = new Map<string, number>();
  private prompted = new Map<string, { expiry: number; authVersion: ConsentAuthVersion | undefined }>();
  constructor(private readonly deps: Deps) {}

  private isIncomingVersionStale(
    peer: string,
    admitted: ConsentAuthVersion | undefined,
  ): boolean {
    if (!admitted || !this.deps.authVersion) return false;
    const current = this.deps.authVersion(peer);
    return admitted.control < current.control || admitted.device < current.device;
  }

  private isOutgoingVersionStale(
    peer: string,
    admitted: ConsentAuthVersion | undefined,
  ): boolean {
    if (!admitted || !this.deps.authVersion) return false;
    const current = this.deps.authVersion(peer);
    return admitted.device < current.device;
  }

  request(peer: string, purpose: string): Promise<ConsentResult> {
    if (!isCindyApp(this.deps.app?.(peer)) || !this.deps.eligible(peer)) return Promise.resolve('unavailable');
    if (!purpose.trim() || purpose.length > 500) return Promise.resolve('failed');
    // Settle any expired pre-revocation outgoing request for this peer before checking 'busy'
    // so post-restore retries never wait up to 47s for delayed polling or evicted version entries.
    this.reconcileAuth(peer);
    if ([...this.outgoing.values()].some(p => p.peer === peer)) return Promise.resolve('busy');
    const id = randomUUID();
    const authVersion = this.deps.authVersion?.(peer);
    return new Promise(resolve => {
      const timer = setTimeout(() => finish('no_response'), TTL + 2_000);
      const finish = (result: ConsentResult) => {
        clearTimeout(timer);
        this.outgoing.delete(id);
        resolve(result);
      };
      this.outgoing.set(id, { peer, scope: this.deps.scope(), authVersion, finish });
      try { this.deps.send(peer, { version: 1, kind: 'request', id, purpose: purpose.trim(), ttlMs: TTL }); }
      catch { finish('unavailable'); }
    });
  }

  async receive(peer: string, raw: unknown): Promise<void> {
    if (!isCindyApp(this.deps.app?.(peer)) || !this.deps.eligible(peer) || !raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const frame = raw as Record<string, unknown>;
    if (frame.version !== 1 || typeof frame.id !== 'string' || !/^[a-f0-9-]{36}$/.test(frame.id)) return;
    const id = frame.id;
    if (frame.kind === 'result') {
      const pending = this.outgoing.get(id);
      if (!pending || pending.peer !== peer || pending.scope !== this.deps.scope()) return;
      if (this.isOutgoingVersionStale(peer, pending.authVersion)) {
        // Settle and clear stale pre-revocation outgoing request immediately so late results
        // cannot complete it and subsequent retries are not blocked by 'busy'.
        pending.finish('unavailable');
        return;
      }
      if (['enabled', 'declined', 'expired', 'busy', 'failed', 'unavailable'].includes(String(frame.result))) {
        pending.finish(frame.result as ConsentResult);
      }
      return;
    }
    if (frame.kind !== 'request' || typeof frame.purpose !== 'string' || !frame.purpose.trim() || frame.purpose.length > 500 ||
      typeof frame.ttlMs !== 'number' || !Number.isFinite(frame.ttlMs)) return;
    // A relative lifetime, counted on this computer's own clock: two computers' clocks
    // may differ by far more than the dialog lifetime.
    const now = Date.now();
    const remaining = Math.min(frame.ttlMs, TTL);
    if (remaining <= 0) return;
    const expiresAt = now + remaining;
    const key = `${peer}:${id}`;
    for (const [entry, expiry] of this.seen) if (expiry <= now) this.seen.delete(entry);
    if (this.seen.has(key)) return;
    // Bounds unsolicited requests and avoids repeatedly presenting a replayed dialog.
    if (this.seen.size >= 64) return;
    this.seen.set(key, now + TTL + 5_000);
    const reply = (result: ConsentResult) => {
      if (this.deps.eligible(peer)) {
        try { this.deps.send(peer, { version: 1, kind: 'result', id, result }); } catch { /* requester times out */ }
      }
    };
    if (this.deps.enabled()) { reply('enabled'); return; }
    // Reconcile the shared incoming dialog slot (which may belong to another peer whose
    // authorization became invalid/stale before polling) as well as this peer's cooldown
    // before checking 'busy'.
    this.reconcileAuth();
    for (const [p, entry] of this.prompted) if (entry.expiry <= now) this.prompted.delete(p);
    if (this.incoming || this.prompted.has(peer)) { reply('busy'); return; }
    const authVersion = this.deps.authVersion?.(peer);
    this.prompted.set(peer, { expiry: now + 60_000, authVersion });
    const scope = this.deps.scope();
    const active = { peer, id, authVersion, abort: new AbortController() };
    this.incoming = active;
    const timer = setTimeout(() => active.abort.abort(), Math.min(remaining, TTL));
    let onAbort!: () => void;
    const aborted = new Promise<false>(resolve => {
      onAbort = () => resolve(false);
      active.abort.signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      // Some native window failures never settle their promise. Expiry must still
      // return a result and release admission independently of dialog completion.
      const accepted = await Promise.race([
        this.deps.prompt(peer, consentDisplayText(frame.purpose), active.abort.signal), aborted,
      ]);
      if (this.incoming !== active || this.deps.scope() !== scope || !this.deps.eligible(peer)) return;
      if (
        active.abort.signal.aborted ||
        Date.now() >= expiresAt ||
        this.isIncomingVersionStale(peer, authVersion)
      ) {
        reply('expired');
        return;
      }
      if (!accepted) { reply('declined'); return; }
      await this.deps.enable(() => {
        if (
          this.incoming !== active ||
          this.deps.scope() !== scope ||
          active.abort.signal.aborted ||
          Date.now() >= expiresAt ||
          !this.deps.eligible(peer) ||
          this.isIncomingVersionStale(peer, authVersion)
        ) {
          throw new Error('Remote control consent is no longer current');
        }
      });
      if (
        this.incoming === active &&
        this.deps.scope() === scope &&
        this.deps.eligible(peer) &&
        !this.isIncomingVersionStale(peer, authVersion)
      ) {
        reply(this.deps.enabled() ? 'enabled' : 'failed');
      }
    } catch {
      if (this.incoming === active && this.deps.scope() === scope) {
        reply(
          active.abort.signal.aborted || this.isIncomingVersionStale(peer, authVersion)
            ? 'expired'
            : 'failed',
        );
      }
    }
    finally {
      clearTimeout(timer);
      active.abort.signal.removeEventListener('abort', onAbort);
      if (this.incoming === active) this.incoming = null;
    }
  }

  /**
   * Reconciles pending consent dialogs, outgoing requests, and prompt cooldowns against the
   * live `authVersion` (for `onlyPeer` when supplied, or across all held consent peers when
   * omitted — covering global revocation bumps and bounded-table floor evictions).
   * Preserves fresh post-restore entries whose admitted version matches current authorization.
   */
  reconcileAuth(onlyPeer?: string): void {
    if (
      this.incoming &&
      (!onlyPeer || this.incoming.peer === onlyPeer) &&
      (!this.deps.eligible(this.incoming.peer) ||
        this.isIncomingVersionStale(this.incoming.peer, this.incoming.authVersion))
    ) {
      const stale = this.incoming;
      this.incoming = null;
      stale.abort.abort();
    }
    if (!this.deps.authVersion) return;
    for (const [peer, entry] of [...this.prompted.entries()]) {
      if (onlyPeer && peer !== onlyPeer) continue;
      if (this.isIncomingVersionStale(peer, entry.authVersion)) {
        this.prompted.delete(peer);
      }
    }
    for (const pending of [...this.outgoing.values()]) {
      if (onlyPeer && pending.peer !== onlyPeer) continue;
      if (this.isOutgoingVersionStale(pending.peer, pending.authVersion)) {
        pending.finish('unavailable');
      }
    }
  }

  /** Explicit revocation (local or remote `link-close('revoked')`): immediately expires
   * any pending dialog, outgoing request, and prompt cooldown for `peer` so a later
   * restore/re-link cannot accept a late pre-revocation result or get blocked by old cooldown. */
  peerRevoked(peer: string): void {
    this.prompted.delete(peer);
    if (this.incoming?.peer === peer) {
      const stale = this.incoming;
      this.incoming = null;
      stale.abort.abort();
    }
    for (const pending of [...this.outgoing.values()]) {
      if (pending.peer === peer) pending.finish('unavailable');
    }
  }

  /** The peer went offline: its dialog and pending request belong to a link that no longer exists,
   * and a quick reconnect must not revive them. */
  peerGone(peer: string): void {
    if (this.incoming?.peer === peer) this.incoming.abort.abort();
    for (const pending of [...this.outgoing.values()]) if (pending.peer === peer) pending.finish('unavailable');
  }

  reset(): void {
    this.incoming?.abort.abort();
    this.incoming = null;
    for (const pending of this.outgoing.values()) pending.finish('unavailable');
  }
}
