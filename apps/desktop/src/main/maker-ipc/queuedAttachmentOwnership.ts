export type QueuedAttachmentCleanup = () => void | Promise<void>;

export type QueuedAttachmentReceipt =
  { kind: 'cache'; url: string }
  | { kind: 'media'; url: string; refId: string };

export type QueuedAttachmentOwnershipOptions = {
  cleanupAfterDurable?: QueuedAttachmentCleanup;
  parts?: ReadonlyArray<{ refs: readonly string[]; cleanup: QueuedAttachmentCleanup; receipt?: QueuedAttachmentReceipt }>;
};

type OwnedAttachment = { refs: ReadonlySet<string>; cleanup: QueuedAttachmentCleanup; receipt?: QueuedAttachmentReceipt };

type QueuedAttachmentOwnership = {
  parts: OwnedAttachment[];
  cleanupAfterDurable?: QueuedAttachmentCleanup;
  accepted: boolean;
  durableBoundaryReached: boolean;
  persistenceInFlight: boolean;
  discardRequested: boolean;
};

type QueuedAttachmentClientOwnership = {
  owners: Map<string, QueuedAttachmentOwnership>;
  currentOwnerId: string | null;
};

export type QueuedAttachmentCleanupError = {
  sessionId: string;
  clientId: string;
  error: unknown;
};

export class QueuedAttachmentOwnershipRegistry {
  private readonly ownership = new Map<
    string,
    Map<string, QueuedAttachmentClientOwnership>
  >();
  private nextOwnerId = 0;

  constructor(private readonly onCleanupError?: (failure: QueuedAttachmentCleanupError) => void) {}

  register(
    sessionId: string,
    clientId: string,
    cleanup: QueuedAttachmentCleanup | undefined,
    options?: QueuedAttachmentOwnershipOptions,
  ): string | null {
    const parts: OwnedAttachment[] = options?.parts?.length
      ? options.parts.map((part) => ({ ...part, refs: new Set(part.refs) }))
      : cleanup
        ? [{ refs: new Set(), cleanup }]
        : [];
    if (parts.length === 0 && !options?.cleanupAfterDurable) return null;
    let byClient = this.ownership.get(sessionId);
    if (!byClient) {
      byClient = new Map();
      this.ownership.set(sessionId, byClient);
    }
    let clientOwnership = byClient.get(clientId);
    if (!clientOwnership) {
      clientOwnership = { owners: new Map(), currentOwnerId: null };
      byClient.set(clientId, clientOwnership);
    }
    const ownerId = `${clientId}:${++this.nextOwnerId}`;
    clientOwnership.owners.set(ownerId, {
      parts,
      ...(options?.cleanupAfterDurable ? { cleanupAfterDurable: options.cleanupAfterDurable } : {}),
      accepted: false,
      durableBoundaryReached: false,
      persistenceInFlight: false,
      discardRequested: false,
    });
    return ownerId;
  }

  activateCurrentOwner(sessionId: string, clientId: string, ownerId: string): string | null {
    const clientOwnership = this.ownership.get(sessionId)?.get(clientId);
    const owner = clientOwnership?.owners.get(ownerId);
    if (!clientOwnership || !owner) return null;
    owner.accepted = true;
    const previousOwnerId = clientOwnership.currentOwnerId;
    clientOwnership.currentOwnerId = ownerId;
    return previousOwnerId;
  }

  restoreCurrentOwner(sessionId: string, clientId: string, ownerId: string | null): void {
    const clientOwnership = this.ownership.get(sessionId)?.get(clientId);
    if (!clientOwnership) return;
    clientOwnership.currentOwnerId =
      ownerId && clientOwnership.owners.has(ownerId) ? ownerId : null;
  }

  retainReferencedOwners(
    sessionId: string,
    clientId: string,
    keepOwnerId: string | null,
    isReferenced: (ref: string) => boolean,
  ): string | null {
    const clientOwnership = this.ownership.get(sessionId)?.get(clientId);
    if (!clientOwnership) return null;
    let survivorId = keepOwnerId && clientOwnership.owners.has(keepOwnerId) ? keepOwnerId : null;
    for (const [ownerId, owner] of [...clientOwnership.owners]) {
      if (ownerId === survivorId || !owner.accepted) continue;
      const kept = owner.parts.filter((part) => [...part.refs].some(isReferenced));
      if (kept.length === 0) continue;
      const dropped = owner.parts.filter((part) => !kept.includes(part));
      if (!survivorId) {
        survivorId = ownerId;
        owner.parts = kept;
      } else {
        const survivor = clientOwnership.owners.get(survivorId)!;
        survivor.parts.push(...kept);
        const pendingRemote = owner.durableBoundaryReached ? undefined : owner.cleanupAfterDurable;
        if (pendingRemote) {
          const survivorRemote = survivor.cleanupAfterDurable;
          survivor.cleanupAfterDurable = survivorRemote
            ? async () => {
                await survivorRemote();
                await pendingRemote();
              }
            : pendingRemote;
          survivor.durableBoundaryReached = false;
        }
        survivor.persistenceInFlight ||= owner.persistenceInFlight;
        survivor.discardRequested ||= owner.discardRequested;
        clientOwnership.owners.delete(ownerId);
        if (clientOwnership.currentOwnerId === ownerId) clientOwnership.currentOwnerId = survivorId;
      }
      if (dropped.length > 0) {
        clientOwnership.owners.set(`${clientId}:${++this.nextOwnerId}`, {
          parts: dropped,
          accepted: true,
          durableBoundaryReached: true,
          persistenceInFlight: owner.persistenceInFlight,
          discardRequested: owner.discardRequested,
        });
      }
    }
    return survivorId;
  }

  transferCurrent(sessionId: string, from: string, to: string): void {
    const clients = this.ownership.get(sessionId);
    const source = clients?.get(from);
    const ownerId = source?.currentOwnerId;
    const owner = ownerId && source?.owners.get(ownerId);
    if (!clients || !source || !ownerId || !owner) return;
    const target = clients.get(to) ?? { owners: new Map<string, QueuedAttachmentOwnership>(), currentOwnerId: null };
    clients.set(to, target);
    source.owners.delete(ownerId);
    source.currentOwnerId = null;
    const current = target.currentOwnerId && target.owners.get(target.currentOwnerId);
    if (current) {
      current.parts.push(...owner.parts);
      const previousCleanup = current.cleanupAfterDurable;
      if (owner.cleanupAfterDurable) {
        current.cleanupAfterDurable = async () => {
          await previousCleanup?.();
          await owner.cleanupAfterDurable?.();
        };
        current.durableBoundaryReached = false;
      }
    } else {
      target.owners.set(ownerId, owner);
      target.currentOwnerId = ownerId;
    }
    this.prune(sessionId, from);
  }

  getCurrentOwnerId(sessionId: string, clientId: string): string | null {
    return this.ownership.get(sessionId)?.get(clientId)?.currentOwnerId ?? null;
  }

  getCurrentReceipts(sessionId: string, clientId: string): QueuedAttachmentReceipt[] {
    const client = this.ownership.get(sessionId)?.get(clientId);
    const owner = client?.currentOwnerId ? client.owners.get(client.currentOwnerId) : undefined;
    return owner?.parts.flatMap(part => part.receipt ? [part.receipt] : []) ?? [];
  }

  getReceiptsForRefs(
    sessionId: string,
    clientId: string,
    refs: ReadonlySet<string>,
    preferredOwnerId?: string | null,
  ): QueuedAttachmentReceipt[] {
    const client = this.ownership.get(sessionId)?.get(clientId);
    if (!client || refs.size === 0) return [];
    const receipts: QueuedAttachmentReceipt[] = [];
    const seen = new Set<string>();
    const collect = (owner: QueuedAttachmentOwnership | undefined) => {
      if (!owner) return;
      for (const part of owner.parts) {
        if (!part.receipt || ![...part.refs].some((ref) => refs.has(ref))) continue;
        const key = part.receipt.kind === 'media'
          ? `media:${part.receipt.url}:${part.receipt.refId}`
          : `cache:${part.receipt.url}`;
        if (seen.has(key)) continue;
        seen.add(key);
        receipts.push(part.receipt);
      }
    };
    if (preferredOwnerId) collect(client.owners.get(preferredOwnerId));
    if (client.currentOwnerId && client.currentOwnerId !== preferredOwnerId) {
      collect(client.owners.get(client.currentOwnerId));
    }
    for (const [ownerId, owner] of client.owners) {
      if (ownerId === preferredOwnerId || ownerId === client.currentOwnerId) continue;
      collect(owner);
    }
    return receipts;
  }

  hasReferencedPart(
    sessionId: string,
    clientId: string,
    ownerId: string,
    isReferenced: (ref: string) => boolean,
  ): boolean {
    const owner = this.ownership.get(sessionId)?.get(clientId)?.owners.get(ownerId);
    if (!owner) return false;
    return owner.parts.some((part) => [...part.refs].some(isReferenced));
  }

  markPersistenceStarted(sessionId: string, clientId: string): void {
    const clientOwnership = this.ownership.get(sessionId)?.get(clientId);
    if (!clientOwnership) return;
    const currentOwner = clientOwnership.currentOwnerId
      ? clientOwnership.owners.get(clientOwnership.currentOwnerId)
      : undefined;
    if (currentOwner) {
      currentOwner.persistenceInFlight = true;
      return;
    }
    for (const owner of clientOwnership.owners.values()) owner.persistenceInFlight = true;
  }

  async markPersistenceFailed(
    sessionId: string,
    clientId: string,
    opts: { retainForRetry: boolean },
  ): Promise<void> {
    const clientOwnership = this.ownership.get(sessionId)?.get(clientId);
    if (!clientOwnership) return;
    const ownerIds = [...clientOwnership.owners.keys()];
    const currentOwnerId =
      clientOwnership.currentOwnerId ?? (ownerIds.length === 1 ? ownerIds[0] : null);
    const cleanups: QueuedAttachmentCleanup[] = [];
    for (const [ownerId, owner] of clientOwnership.owners) {
      owner.persistenceInFlight = false;
      const isCurrent = ownerId === currentOwnerId;
      if (
        opts.retainForRetry &&
        !owner.discardRequested &&
        (isCurrent || clientOwnership.currentOwnerId === null)
      ) {
        continue;
      }
      clientOwnership.owners.delete(ownerId);
      cleanups.push(...localCleanups(owner));
      if (owner.cleanupAfterDurable && !owner.durableBoundaryReached) {
        cleanups.push(owner.cleanupAfterDurable);
      }
    }
    clientOwnership.currentOwnerId = null;
    this.prune(sessionId, clientId);
    await this.runCleanups(sessionId, clientId, cleanups);
  }

  async markDurable(sessionId: string, clientId: string, ownerId?: string): Promise<void> {
    const clientOwnership = this.ownership.get(sessionId)?.get(clientId);
    if (!clientOwnership) return;
    const cleanups: QueuedAttachmentCleanup[] = [];
    for (const [candidateId, owner] of clientOwnership.owners) {
      if (ownerId !== undefined && candidateId !== ownerId) continue;
      if (owner.durableBoundaryReached) continue;
      owner.durableBoundaryReached = true;
      if (owner.cleanupAfterDurable) {
        cleanups.push(owner.cleanupAfterDurable);
        owner.cleanupAfterDurable = undefined;
      }
    }
    await this.runCleanups(sessionId, clientId, cleanups);
  }

  async settleDurable(
    sessionId: string,
    clientId: string,
    ownerId?: string,
  ): Promise<void> {
    const clientOwnership = this.ownership.get(sessionId)?.get(clientId);
    if (!clientOwnership) return;
    const persistedOwnerId = ownerId ?? clientOwnership.currentOwnerId;
    if (persistedOwnerId && !clientOwnership.owners.has(persistedOwnerId)) {
      return;
    }
    const cleanups: QueuedAttachmentCleanup[] = [];
    if (!persistedOwnerId) {
      for (const owner of clientOwnership.owners.values()) {
        owner.durableBoundaryReached = true;
        if (owner.cleanupAfterDurable) cleanups.push(owner.cleanupAfterDurable);
      }
      clientOwnership.owners.clear();
      clientOwnership.currentOwnerId = null;
      this.prune(sessionId, clientId);
      await this.runCleanups(sessionId, clientId, cleanups);
      return;
    }
    for (const [candidateId, owner] of clientOwnership.owners) {
      const persistedOwner = candidateId === persistedOwnerId;
      if (persistedOwner) {
        if (owner.cleanupAfterDurable && !owner.durableBoundaryReached) {
          cleanups.push(owner.cleanupAfterDurable);
        }
      } else {
        cleanups.push(...localCleanups(owner));
        if (owner.cleanupAfterDurable && !owner.durableBoundaryReached) {
          cleanups.push(owner.cleanupAfterDurable);
        }
      }
      clientOwnership.owners.delete(candidateId);
    }
    clientOwnership.currentOwnerId = null;
    this.prune(sessionId, clientId);
    await this.runCleanups(sessionId, clientId, cleanups);
  }

  discardClient(sessionId: string, clientId: string, keepOwnerId?: string): Promise<void> {
    return this.discardWhere(sessionId, clientId, (ownerId) => ownerId !== keepOwnerId);
  }

  discardSuperseded(
    sessionId: string,
    clientId: string,
    isProtected?: (ref: string) => boolean,
  ): Promise<void> {
    const clientOwnership = this.ownership.get(sessionId)?.get(clientId);
    if (!clientOwnership) return Promise.resolve();
    const currentOwnerId = clientOwnership.currentOwnerId ?? null;
    if (!isProtected) {
      return this.discardWhere(
        sessionId,
        clientId,
        (ownerId) =>
          ownerId !== currentOwnerId && clientOwnership.owners.get(ownerId)?.accepted === true,
      );
    }
    const cleanups: QueuedAttachmentCleanup[] = [];
    for (const [ownerId, owner] of [...clientOwnership.owners]) {
      if (ownerId === currentOwnerId || !owner.accepted) continue;
      if (owner.persistenceInFlight) {
        owner.discardRequested = true;
        continue;
      }
      const keptParts = owner.parts.filter((part) => [...part.refs].some(isProtected));
      const droppedParts = owner.parts.filter((part) => !keptParts.includes(part));
      if (keptParts.length > 0) {
        owner.parts = keptParts;
        cleanups.push(...droppedParts.map((part) => part.cleanup));
        continue;
      }
      clientOwnership.owners.delete(ownerId);
      cleanups.push(...localCleanups(owner));
      if (owner.cleanupAfterDurable && !owner.durableBoundaryReached) {
        cleanups.push(owner.cleanupAfterDurable);
      }
    }
    this.prune(sessionId, clientId);
    return this.runCleanups(sessionId, clientId, cleanups);
  }

  discardSpecific(sessionId: string, clientId: string, ownerId: string): Promise<void> {
    return this.discardWhere(sessionId, clientId, (candidate) => candidate === ownerId);
  }

  releaseClient(sessionId: string, clientId: string): void {
    const clientOwnership = this.ownership.get(sessionId)?.get(clientId);
    if (!clientOwnership) return;
    if ([...clientOwnership.owners.values()].some((owner) => !owner.durableBoundaryReached)) {
      return;
    }
    this.ownership.get(sessionId)?.delete(clientId);
    this.prune(sessionId, clientId);
  }

  releaseSpecific(sessionId: string, clientId: string, ownerId: string): void {
    const clientOwnership = this.ownership.get(sessionId)?.get(clientId);
    if (!clientOwnership) return;
    const owner = clientOwnership.owners.get(ownerId);
    if (!owner || !owner.durableBoundaryReached) return;
    clientOwnership.owners.delete(ownerId);
    if (clientOwnership.currentOwnerId === ownerId) clientOwnership.currentOwnerId = null;
    this.prune(sessionId, clientId);
  }

  async discardSession(sessionId: string): Promise<void> {
    const clientIds = [...(this.ownership.get(sessionId)?.keys() ?? [])];
    await Promise.all(clientIds.map((clientId) => this.discardClient(sessionId, clientId)));
  }

  private async discardWhere(
    sessionId: string,
    clientId: string,
    predicate: (ownerId: string) => boolean,
  ): Promise<void> {
    const clientOwnership = this.ownership.get(sessionId)?.get(clientId);
    if (!clientOwnership) return;
    const cleanups: QueuedAttachmentCleanup[] = [];
    for (const [ownerId, owner] of clientOwnership.owners) {
      if (!predicate(ownerId)) continue;
      if (owner.persistenceInFlight) {
        owner.discardRequested = true;
        continue;
      }
      clientOwnership.owners.delete(ownerId);
      if (clientOwnership.currentOwnerId === ownerId) clientOwnership.currentOwnerId = null;
      cleanups.push(...localCleanups(owner));
      if (owner.cleanupAfterDurable && !owner.durableBoundaryReached) {
        cleanups.push(owner.cleanupAfterDurable);
      }
    }
    this.prune(sessionId, clientId);
    await this.runCleanups(sessionId, clientId, cleanups);
  }

  private prune(sessionId: string, clientId: string): void {
    const byClient = this.ownership.get(sessionId);
    const clientOwnership = byClient?.get(clientId);
    if (clientOwnership?.owners.size === 0) byClient?.delete(clientId);
    if (byClient?.size === 0) this.ownership.delete(sessionId);
  }

  private async runCleanups(
    sessionId: string,
    clientId: string,
    cleanups: QueuedAttachmentCleanup[],
  ): Promise<void> {
    await Promise.all(
      cleanups.map(async (cleanup) => {
        try {
          await cleanup();
        } catch (error) {
          this.onCleanupError?.({ sessionId, clientId, error });
        }
      }),
    );
  }
}

function localCleanups(owner: QueuedAttachmentOwnership): QueuedAttachmentCleanup[] {
  return owner.parts.map((part) => part.cleanup);
}
