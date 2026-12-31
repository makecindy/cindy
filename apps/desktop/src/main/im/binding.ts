import { eq } from 'drizzle-orm';

import type {
  BindingChangeEvent,
  BindingChangeListener,
  BindingStore,
  IdentityKey,
} from '@cindy/im';

import { drizzleForWrite } from '../localDb/client/drizzleProxy.js';
import { getDbClient } from '../localDb/client/current';
import { invalidateSessionGetFlight } from '../localDb/ipc/sessionGetSingleFlight';
import { imBindings } from '../localDb/schema';
import { createLogger } from '../logger';
import type { ImBindingSnapshotRow } from '../../shared/imClientControl.js';
import { bindingIdentityKey as keyOf, selectBindingWinners } from './bindingSnapshot.js';

const log = createLogger('im:binding');

export interface BindingAttachResult {
  displaced: {
    identity: IdentityKey;
    attachedViaCardMessageId: string | null;
  } | null;
}

export class SqliteBindingStore implements BindingStore<string> {
  private readonly forward = new Map<string, string>();
  private readonly reverse = new Map<string, IdentityKey>();
  private readonly attachCardIds = new Map<string, string>();
  private readonly listeners = new Set<BindingChangeListener<string>>();
  private preloaded = false;
  private mutationQueue: Promise<void> = Promise.resolve();

  preload(readSnapshot?: () => Promise<ImBindingSnapshotRow[]>): Promise<void> {
    return this.enqueueMutation(async () => {
      if (this.preloaded) return;
      const dbClient = readSnapshot ? undefined : getDbClient();
      const rows = dbClient ? await dbClient.drizzle.select().from(imBindings) : await readSnapshot!();
      const { winnersByTarget, staleIdentities } = selectBindingWinners(rows);

      this.installSnapshot(winnersByTarget);
      if (dbClient && staleIdentities.length > 0) {
        await dbClient.tx('im.deleteBindings', {
          identities: staleIdentities.map((identity) => ({
            channel: identity.channel,
            botContextId: identity.botContextId,
            userId: identity.userId,
            scopeKey: identity.scopeKey ?? '',
          })),
        });
      }
      this.preloaded = true;
      log.info(
        `preload loaded ${winnersByTarget.size} im_bindings` +
          (dbClient && staleIdentities.length > 0
            ? ` (removed ${staleIdentities.length} stale takeover(s))`
            : ''),
      );
    });
  }

  reloadFromSnapshot(read: () => ReturnType<typeof selectBindingWinners>): Promise<void> {
    return this.enqueueMutation(async () => {
      this.installSnapshot(read().winnersByTarget);
      this.preloaded = true;
    });
  }

  private installSnapshot(winners: ReturnType<typeof selectBindingWinners>['winnersByTarget']): void {
    this.forward.clear();
    this.reverse.clear();
    this.attachCardIds.clear();
    for (const [sessionId, winner] of winners) {
      const key = keyOf(winner.identity);
      this.forward.set(key, sessionId);
      this.reverse.set(sessionId, winner.identity);
      if (winner.cardMessageId) this.attachCardIds.set(key, winner.cardMessageId);
    }
  }

  revokeTarget(target: string, commit: () => IdentityKey | null): Promise<IdentityKey | null> {
    return this.enqueueMutation(async () => {
      invalidateSessionGetFlight(target);
      let removed: IdentityKey | null;
      try {
        removed = commit();
      } finally {
        invalidateSessionGetFlight(target);
      }

      const indexed = this.reverse.get(target);
      if (indexed) {
        const key = keyOf(indexed);
        this.forward.delete(key);
        this.attachCardIds.delete(key);
        this.reverse.delete(target);
      }
      const detached = indexed ?? removed;
      if (detached) this.emit({ identity: detached, value: null, prevValue: target });
      return removed;
    });
  }

  retargetSession(previousTarget: string, nextTarget: string): Promise<boolean> {
    if (!previousTarget || !nextTarget || previousTarget === nextTarget) return Promise.resolve(false);
    return this.enqueueMutation(async () => {
      invalidateSessionGetFlight(previousTarget);
      invalidateSessionGetFlight(nextTarget);
      const identity = this.reverse.get(previousTarget);
      if (!identity) return false;
      const key = keyOf(identity);
      this.forward.set(key, nextTarget);
      this.reverse.delete(previousTarget);
      this.reverse.set(nextTarget, identity);
      this.emit({ identity, value: nextTarget, prevValue: previousTarget });
      return true;
    });
  }

  resetRuntime(): void {
    this.forward.clear();
    this.reverse.clear();
    this.attachCardIds.clear();
    this.preloaded = false;
    log.info('runtime binding indexes reset');
  }

  get(identity: IdentityKey): string | null {
    return this.forward.get(keyOf(identity)) ?? null;
  }

  findByTarget(value: string): IdentityKey | null {
    return this.reverse.get(value) ?? null;
  }

  getAttachCardMessageId(identity: IdentityKey): string | null {
    return this.attachCardIds.get(keyOf(identity)) ?? null;
  }

  listAttachedTargets(): string[] {
    return Array.from(this.reverse.keys());
  }

  listByIdentity(
    channel: string,
    botContextId: string,
    userId: string,
  ): Array<{ identity: IdentityKey; targetSessionId: string }> {
    const out: Array<{ identity: IdentityKey; targetSessionId: string }> = [];
    for (const [sessionId, id] of this.reverse) {
      if (id.channel === channel && id.botContextId === botContextId && id.userId === userId) {
        out.push({ identity: id, targetSessionId: sessionId });
      }
    }
    return out;
  }

  attach(
    identity: IdentityKey,
    value: string,
    options?: { attachedViaCardMessageId?: string },
  ): Promise<void> {
    return this.attachWithResult(identity, value, options).then(() => undefined);
  }

  attachWithResult(
    identity: IdentityKey,
    value: string,
    options?: { attachedViaCardMessageId?: string },
  ): Promise<BindingAttachResult> {
    return this.enqueueMutation(async () => {
      const now = Date.now();
      const dbClient = getDbClient();
      const identityKey = keyOf(identity);
      const displacedIdentity = this.reverse.get(value);
      const displaced =
        displacedIdentity !== undefined && keyOf(displacedIdentity) !== identityKey
        ? {
            identity: displacedIdentity,
            attachedViaCardMessageId:
              this.attachCardIds.get(keyOf(displacedIdentity)) ?? null,
          }
        : null;

      const oldSessionId = this.forward.get(identityKey);
      invalidateSessionGetFlight(value);
      if (oldSessionId && oldSessionId !== value) invalidateSessionGetFlight(oldSessionId);
      try {
        await dbClient.tx('im.replaceBinding', {
          channel: identity.channel,
          botContextId: identity.botContextId,
          userId: identity.userId,
          scopeKey: identity.scopeKey ?? '',
          targetSessionId: value,
          attachedAt: now,
          attachedViaCardMessageId: options?.attachedViaCardMessageId ?? null,
        });
      } finally {
        invalidateSessionGetFlight(value);
        if (oldSessionId && oldSessionId !== value) invalidateSessionGetFlight(oldSessionId);
      }

      if (oldSessionId && oldSessionId !== value) {
        const reverseIdentity = this.reverse.get(oldSessionId);
        if (reverseIdentity && keyOf(reverseIdentity) === identityKey) {
          this.reverse.delete(oldSessionId);
        }
      }
      if (displaced) {
        const displacedKey = keyOf(displaced.identity);
        this.forward.delete(displacedKey);
        this.attachCardIds.delete(displacedKey);
      }
      this.forward.set(identityKey, value);
      this.reverse.set(value, identity);
      if (options?.attachedViaCardMessageId) {
        this.attachCardIds.set(identityKey, options.attachedViaCardMessageId);
      } else {
        this.attachCardIds.delete(identityKey);
      }

      log.info(
        `attach channel=${identity.channel} bot=...${identity.botContextId.slice(-6)} ` +
          `user=...${identity.userId.slice(-8)} → session=...${value.slice(-8)}` +
          (oldSessionId && oldSessionId !== value
            ? ` (replaced old session=...${oldSessionId.slice(-8)})`
            : ''),
      );
      if (displaced) {
        this.emit({ identity: displaced.identity, value: null, prevValue: value });
      }
      this.emit({ identity, value, prevValue: oldSessionId ?? null });
      return { displaced };
    });
  }

  detach(identity: IdentityKey): Promise<void> {
    return this.detachIfTarget(identity).then(() => undefined);
  }

  detachIfTarget(
    identity: IdentityKey,
    expectedTargetSessionId?: string,
    assertCurrent?: () => void,
  ): Promise<boolean> {
    return this.enqueueMutation(async () => {
      const k = keyOf(identity);
      const oldSessionId = this.forward.get(k);
      if (!oldSessionId) {
        log.debug(
          `detach noop (not attached) channel=${identity.channel} user=...${identity.userId.slice(-8)}`,
        );
        return false;
      }
      if (expectedTargetSessionId && oldSessionId !== expectedTargetSessionId) {
        log.debug(
          `detach noop (target changed) channel=${identity.channel} ` +
            `expected=...${expectedTargetSessionId.slice(-8)} actual=...${oldSessionId.slice(-8)}`,
        );
        return false;
      }
      const db = drizzleForWrite(getDbClient(), assertCurrent);
      invalidateSessionGetFlight(oldSessionId);
      try {
        const deletion = db.delete(imBindings).where(eq(imBindings.targetSessionId, oldSessionId));
        if (assertCurrent) {
          assertCurrent();
          await deletion.run();
        } else {
          await deletion;
        }
      } finally {
        invalidateSessionGetFlight(oldSessionId);
      }
      this.forward.delete(k);
      const reverseIdentity = this.reverse.get(oldSessionId);
      if (reverseIdentity && keyOf(reverseIdentity) === k) {
        this.reverse.delete(oldSessionId);
      }
      this.attachCardIds.delete(k);

      log.info(
        `detach channel=${identity.channel} bot=...${identity.botContextId.slice(-6)} ` +
          `user=...${identity.userId.slice(-8)} (was session=...${oldSessionId.slice(-8)})`,
      );
      this.emit({ identity, value: null, prevValue: oldSessionId });
      return true;
    });
  }

  applyPersistedDetach(identity: IdentityKey, expectedTargetSessionId: string): Promise<boolean> {
    return this.enqueueMutation(async () => {
      const k = keyOf(identity);
      const oldSessionId = this.forward.get(k);
      if (oldSessionId !== expectedTargetSessionId) return false;
      this.forward.delete(k);
      const reverseIdentity = this.reverse.get(oldSessionId);
      if (reverseIdentity && keyOf(reverseIdentity) === k) {
        this.reverse.delete(oldSessionId);
      }
      this.attachCardIds.delete(k);
      this.emit({ identity, value: null, prevValue: oldSessionId });
      return true;
    });
  }

  onChange(listener: BindingChangeListener<string>): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: BindingChangeEvent<string>): void {
    for (const l of this.listeners) {
      try {
        l(event);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`binding onChange listener threw (non-fatal): ${msg}`);
      }
    }
  }

  private enqueueMutation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationQueue.then(operation, operation);
    this.mutationQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

export const bindingStore = new SqliteBindingStore();

export async function executeDetach(
  identity: IdentityKey,
  source: `${string}-slash` | 'desktop-revoke',
  assertCurrent?: () => void,
): Promise<{ wasAttached: boolean; targetSessionId: string | null }> {
  const targetSessionId = bindingStore.get(identity);
  if (!targetSessionId) {
    return { wasAttached: false, targetSessionId: null };
  }

  try {
    const detached = await bindingStore.detachIfTarget(identity, targetSessionId, assertCurrent);
    if (!detached) {
      return { wasAttached: false, targetSessionId: null };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`executeDetach: bindingStore.detach failed: ${msg}`);
    throw err;
  }

  log.info(
    `executeDetach done source=${source} channel=${identity.channel} ` +
      `user=...${identity.userId.slice(-8)} (was session=...${targetSessionId.slice(-8)})`,
  );
  return { wasAttached: true, targetSessionId };
}
