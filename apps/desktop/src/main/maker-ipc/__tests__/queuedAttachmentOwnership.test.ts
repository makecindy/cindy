import { describe, expect, it, vi } from 'vitest';

import { QueuedAttachmentOwnershipRegistry } from '../queuedAttachmentOwnership';

describe('QueuedAttachmentOwnershipRegistry', () => {
  it('transfers attached parts before discarding the removed queue row and survives editing', async () => {
    const registry = new QueuedAttachmentOwnershipRegistry();
    const cleanups = [vi.fn(), vi.fn()];
    for (const [index, id] of ['a', 'b'].entries()) {
      const owner = registry.register('s', id, undefined, { parts: [{
        refs: [id], cleanup: cleanups[index]!, receipt: { kind: 'cache', url: id },
      }] })!;
      registry.activateCurrentOwner('s', id, owner);
    }
    registry.transferCurrent('s', 'b', 'a');
    await registry.discardClient('s', 'b');
    expect(registry.getCurrentReceipts('s', 'a').map(r => r.url)).toEqual(['a', 'b']);
    expect(cleanups[1]).not.toHaveBeenCalled();
    const surviving = registry.retainReferencedOwners('s', 'a', null, ref => ref === 'b');
    registry.activateCurrentOwner('s', 'a', surviving!);
    await registry.discardSuperseded('s', 'a');
    expect(registry.getCurrentReceipts('s', 'a').map(r => r.url)).toEqual(['b']);
    expect(cleanups[0]).toHaveBeenCalledOnce();
    expect(cleanups[1]).not.toHaveBeenCalled();
  });

  it('defers discard during persistence and transfers ownership to the durable row', async () => {
    const cleanup = vi.fn(async () => {});
    const registry = new QueuedAttachmentOwnershipRegistry();
    const ownerId = registry.register('session-1', 'client-1', cleanup);
    registry.activateCurrentOwner('session-1', 'client-1', ownerId!);

    registry.markPersistenceStarted('session-1', 'client-1');
    await registry.discardClient('session-1', 'client-1');
    expect(cleanup).not.toHaveBeenCalled();

    registry.releaseClient('session-1', 'client-1');
    expect(cleanup).not.toHaveBeenCalled();
  });

  it('runs a deferred discard when persistence fails', async () => {
    const cleanup = vi.fn(async () => {});
    const registry = new QueuedAttachmentOwnershipRegistry();
    const ownerId = registry.register('session-1', 'client-1', cleanup);
    registry.activateCurrentOwner('session-1', 'client-1', ownerId!);

    registry.markPersistenceStarted('session-1', 'client-1');
    await registry.discardClient('session-1', 'client-1');
    await registry.markPersistenceFailed('session-1', 'client-1', {
      retainForRetry: true,
    });

    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('keeps a retryable owner after persistence fails without a discard', async () => {
    const cleanup = vi.fn(async () => {});
    const registry = new QueuedAttachmentOwnershipRegistry();
    const ownerId = registry.register('session-1', 'client-1', cleanup);
    registry.activateCurrentOwner('session-1', 'client-1', ownerId!);

    registry.markPersistenceStarted('session-1', 'client-1');
    await registry.markPersistenceFailed('session-1', 'client-1', {
      retainForRetry: true,
    });
    expect(cleanup).not.toHaveBeenCalled();

    await registry.discardClient('session-1', 'client-1');
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('cleans a non-retryable owner when persistence fails', async () => {
    const cleanup = vi.fn(async () => {});
    const registry = new QueuedAttachmentOwnershipRegistry();
    const ownerId = registry.register('session-1', 'client-1', cleanup);
    registry.activateCurrentOwner('session-1', 'client-1', ownerId!);

    registry.markPersistenceStarted('session-1', 'client-1');
    await registry.markPersistenceFailed('session-1', 'client-1', {
      retainForRetry: false,
    });

    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('holds remote cleanup until the queue crosses a durable boundary', async () => {
    const localCleanup = vi.fn(async () => {});
    const remoteCleanup = vi.fn(async () => {});
    const registry = new QueuedAttachmentOwnershipRegistry();
    const ownerId = registry.register('session-1', 'client-1', localCleanup, {
      cleanupAfterDurable: remoteCleanup,
    });
    registry.activateCurrentOwner('session-1', 'client-1', ownerId!);

    expect(ownerId).toBeTruthy();
    expect(remoteCleanup).not.toHaveBeenCalled();
    await registry.markDurable('session-1', 'client-1', ownerId!);

    expect(remoteCleanup).toHaveBeenCalledTimes(1);
    expect(localCleanup).not.toHaveBeenCalled();
    await registry.markDurable('session-1', 'client-1', ownerId!);
    expect(remoteCleanup).toHaveBeenCalledTimes(1);

    registry.releaseClient('session-1', 'client-1');
    expect(localCleanup).not.toHaveBeenCalled();
  });

  it('cleans both local and remote ownership on explicit discard', async () => {
    const localCleanup = vi.fn(async () => {});
    const remoteCleanup = vi.fn(async () => {});
    const registry = new QueuedAttachmentOwnershipRegistry();
    registry.register('session-1', 'client-1', localCleanup, {
      cleanupAfterDurable: remoteCleanup,
    });

    await registry.discardClient('session-1', 'client-1');

    expect(localCleanup).toHaveBeenCalledTimes(1);
    expect(remoteCleanup).toHaveBeenCalledTimes(1);
  });

  it('retains both ownership callbacks for a retryable persistence failure', async () => {
    const localCleanup = vi.fn(async () => {});
    const remoteCleanup = vi.fn(async () => {});
    const registry = new QueuedAttachmentOwnershipRegistry();
    const ownerId = registry.register('session-1', 'client-1', localCleanup, {
      cleanupAfterDurable: remoteCleanup,
    });
    registry.activateCurrentOwner('session-1', 'client-1', ownerId!);

    registry.markPersistenceStarted('session-1', 'client-1');
    await registry.markPersistenceFailed('session-1', 'client-1', {
      retainForRetry: true,
    });
    expect(localCleanup).not.toHaveBeenCalled();
    expect(remoteCleanup).not.toHaveBeenCalled();

    await registry.discardClient('session-1', 'client-1');
    expect(localCleanup).toHaveBeenCalledTimes(1);
    expect(remoteCleanup).toHaveBeenCalledTimes(1);
  });

  it('cleans superseded owners while preserving the accepted replacement', async () => {
    const oldLocal = vi.fn(async () => {});
    const oldRemote = vi.fn(async () => {});
    const newLocal = vi.fn(async () => {});
    const newRemote = vi.fn(async () => {});
    const registry = new QueuedAttachmentOwnershipRegistry();
    const oldOwnerId = registry.register('session-1', 'client-1', oldLocal, {
      cleanupAfterDurable: oldRemote,
    });
    registry.activateCurrentOwner('session-1', 'client-1', oldOwnerId!);
    const newOwnerId = registry.register('session-1', 'client-1', newLocal, {
      cleanupAfterDurable: newRemote,
    });
    registry.activateCurrentOwner('session-1', 'client-1', newOwnerId!);

    registry.markPersistenceStarted('session-1', 'client-1');
    await registry.markPersistenceFailed('session-1', 'client-1', { retainForRetry: true });

    expect(oldLocal).toHaveBeenCalledTimes(1);
    expect(oldRemote).toHaveBeenCalledTimes(1);
    expect(newLocal).not.toHaveBeenCalled();
    expect(newRemote).not.toHaveBeenCalled();

    await registry.discardClient('session-1', 'client-1');
    expect(newLocal).toHaveBeenCalledTimes(1);
    expect(newRemote).toHaveBeenCalledTimes(1);
  });

  it('settles the persisted replacement atomically and cleans the old owner', async () => {
    const oldLocal = vi.fn(async () => {});
    const oldRemote = vi.fn(async () => {});
    const newLocal = vi.fn(async () => {});
    const newRemote = vi.fn(async () => {});
    const registry = new QueuedAttachmentOwnershipRegistry();
    const oldOwnerId = registry.register('session-1', 'client-1', oldLocal, {
      cleanupAfterDurable: oldRemote,
    });
    registry.activateCurrentOwner('session-1', 'client-1', oldOwnerId!);
    const newOwnerId = registry.register('session-1', 'client-1', newLocal, {
      cleanupAfterDurable: newRemote,
    });
    registry.activateCurrentOwner('session-1', 'client-1', newOwnerId!);

    await registry.settleDurable('session-1', 'client-1');

    expect(oldLocal).toHaveBeenCalledTimes(1);
    expect(oldRemote).toHaveBeenCalledTimes(1);
    expect(newLocal).not.toHaveBeenCalled();
    expect(newRemote).toHaveBeenCalledTimes(1);
    expect(registry.getCurrentOwnerId('session-1', 'client-1')).toBeNull();
  });

  it('keeps the current owner when a queue edit still references its media without a new copy', async () => {
    const cleanup = vi.fn(async () => {});
    const registry = new QueuedAttachmentOwnershipRegistry();
    const ownerId = registry.register('session-1', 'client-1', undefined, {
      parts: [{ refs: ['cindy-media://blobs/a.png', '/blobs/a.png'], cleanup }],
    });
    registry.activateCurrentOwner('session-1', 'client-1', ownerId!);

    const survivor = registry.retainReferencedOwners(
      'session-1',
      'client-1',
      null,
      (ref) => ref === 'cindy-media://blobs/a.png',
    );
    await registry.discardClient('session-1', 'client-1', survivor ?? undefined);

    expect(survivor).toBe(ownerId);
    expect(cleanup).not.toHaveBeenCalled();
    await registry.discardClient('session-1', 'client-1');
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('splits one materialisation so an edit releases only its dropped attachments', async () => {
    const keptLocal = vi.fn(async () => {});
    const droppedLocal = vi.fn(async () => {});
    const remote = vi.fn(async () => {});
    const otherLocal = vi.fn(async () => {});
    const newLocal = vi.fn(async () => {});
    const registry = new QueuedAttachmentOwnershipRegistry();
    const enqueuedOwnerId = registry.register('session-1', 'client-1', undefined, {
      cleanupAfterDurable: remote,
      parts: [
        { refs: ['cindy-media://blobs/kept.png'], cleanup: keptLocal },
        { refs: ['cindy-media://blobs/dropped.png'], cleanup: droppedLocal },
      ],
    });
    registry.activateCurrentOwner('session-1', 'client-1', enqueuedOwnerId!);
    registry.register('session-1', 'client-1', undefined, {
      parts: [{ refs: ['cindy-media://blobs/other.png'], cleanup: otherLocal }],
    });
    const newOwnerId = registry.register('session-1', 'client-1', undefined, {
      parts: [{ refs: ['cindy-media://blobs/new.png'], cleanup: newLocal }],
    });

    const replacement = new Set(['cindy-media://blobs/kept.png', 'cindy-media://blobs/new.png']);
    const survivor = registry.retainReferencedOwners('session-1', 'client-1', newOwnerId, (ref) =>
      replacement.has(ref),
    );
    registry.activateCurrentOwner('session-1', 'client-1', survivor!);
    await registry.discardClient('session-1', 'client-1', survivor!);

    expect(survivor).toBe(newOwnerId);
    expect(droppedLocal).toHaveBeenCalledTimes(1);
    expect(otherLocal).toHaveBeenCalledTimes(1);
    expect(keptLocal).not.toHaveBeenCalled();
    expect(newLocal).not.toHaveBeenCalled();
    expect(remote).not.toHaveBeenCalled();

    await registry.markDurable('session-1', 'client-1', survivor!);
    expect(remote).toHaveBeenCalledTimes(1);
    await registry.settleDurable('session-1', 'client-1');
    expect(keptLocal).not.toHaveBeenCalled();
    expect(newLocal).not.toHaveBeenCalled();
    expect(remote).toHaveBeenCalledTimes(1);
  });

  it('resolves a deferred superseded discard against the owner current when it runs', async () => {
    const firstLocal = vi.fn(async () => {});
    const secondLocal = vi.fn(async () => {});
    const registry = new QueuedAttachmentOwnershipRegistry();
    const firstOwnerId = registry.register('session-1', 'client-1', undefined, {
      parts: [{ refs: ['cindy-media://blobs/first.png'], cleanup: firstLocal }],
    });
    registry.activateCurrentOwner('session-1', 'client-1', firstOwnerId!);

    registry.retainReferencedOwners('session-1', 'client-1', null, (ref) =>
      ref === 'cindy-media://blobs/first.png',
    );
    const secondOwnerId = registry.register('session-1', 'client-1', undefined, {
      parts: [{ refs: ['cindy-media://blobs/second.png'], cleanup: secondLocal }],
    });
    const edit2Refs = new Set(['cindy-media://blobs/first.png', 'cindy-media://blobs/second.png']);
    const survivor = registry.retainReferencedOwners('session-1', 'client-1', secondOwnerId, (ref) =>
      edit2Refs.has(ref),
    );
    registry.activateCurrentOwner('session-1', 'client-1', survivor!);

    await registry.discardSuperseded('session-1', 'client-1');
    await registry.discardSuperseded('session-1', 'client-1');

    expect(survivor).toBe(secondOwnerId);
    expect(firstLocal).not.toHaveBeenCalled();
    expect(secondLocal).not.toHaveBeenCalled();
    await registry.discardClient('session-1', 'client-1');
    expect(firstLocal).toHaveBeenCalledTimes(1);
    expect(secondLocal).toHaveBeenCalledTimes(1);
  });

  it('leaves a later edit preparation that is not accepted yet to its own handler', async () => {
    const acceptedLocal = vi.fn(async () => {});
    const pendingLocal = vi.fn(async () => {});
    const registry = new QueuedAttachmentOwnershipRegistry();
    const acceptedOwnerId = registry.register('session-1', 'client-1', undefined, {
      parts: [{ refs: ['cindy-media://blobs/old.png'], cleanup: acceptedLocal }],
    });
    registry.activateCurrentOwner('session-1', 'client-1', acceptedOwnerId!);
    expect(registry.retainReferencedOwners('session-1', 'client-1', null, () => false)).toBeNull();
    registry.restoreCurrentOwner('session-1', 'client-1', null);
    const pendingOwnerId = registry.register('session-1', 'client-1', undefined, {
      parts: [{ refs: ['cindy-media://blobs/new.png'], cleanup: pendingLocal }],
    });

    await registry.discardSuperseded('session-1', 'client-1');

    expect(acceptedLocal).toHaveBeenCalledTimes(1);
    expect(pendingLocal).not.toHaveBeenCalled();
    registry.activateCurrentOwner('session-1', 'client-1', pendingOwnerId!);
    await registry.discardSuperseded('session-1', 'client-1');
    expect(pendingLocal).not.toHaveBeenCalled();
  });

  it('does not clean a duplicate materialisation that was never accepted', async () => {
    const acceptedCleanup = vi.fn(async () => {});
    const duplicateCleanup = vi.fn(async () => {});
    const registry = new QueuedAttachmentOwnershipRegistry();
    const acceptedOwnerId = registry.register('session-1', 'client-1', acceptedCleanup);
    registry.activateCurrentOwner('session-1', 'client-1', acceptedOwnerId!);
    registry.register('session-1', 'client-1', duplicateCleanup);

    registry.markPersistenceStarted('session-1', 'client-1');
    await registry.markPersistenceFailed('session-1', 'client-1', { retainForRetry: true });

    expect(duplicateCleanup).toHaveBeenCalledTimes(1);
    expect(acceptedCleanup).not.toHaveBeenCalled();
    await registry.discardClient('session-1', 'client-1');
    expect(acceptedCleanup).toHaveBeenCalledTimes(1);
  });

  it('keeps protected superseded parts until protection is released without merging them into current owner', async () => {
    const keepA = vi.fn(async () => {});
    const dropX = vi.fn(async () => {});
    const keepB = vi.fn(async () => {});
    const registry = new QueuedAttachmentOwnershipRegistry();
    const ownerA = registry.register('session-1', 'client-1', undefined, {
      parts: [
        { refs: ['cindy-media://blobs/a.png'], cleanup: keepA },
        { refs: ['cindy-media://blobs/x.png'], cleanup: dropX },
      ],
    });
    registry.activateCurrentOwner('session-1', 'client-1', ownerA!);
    const ownerB = registry.register('session-1', 'client-1', undefined, {
      parts: [{ refs: ['cindy-media://blobs/b.png'], cleanup: keepB }],
    });
    const survivor = registry.retainReferencedOwners('session-1', 'client-1', ownerB, (ref) =>
      ref === 'cindy-media://blobs/b.png',
    );
    registry.activateCurrentOwner('session-1', 'client-1', survivor!);

    await registry.discardSuperseded('session-1', 'client-1', (ref) =>
      ref === 'cindy-media://blobs/a.png',
    );
    expect(dropX).toHaveBeenCalledTimes(1);
    expect(keepA).not.toHaveBeenCalled();
    expect(keepB).not.toHaveBeenCalled();

    await registry.discardSuperseded('session-1', 'client-1');
    expect(keepA).toHaveBeenCalledTimes(1);
    expect(keepB).not.toHaveBeenCalled();

    await registry.settleDurable('session-1', 'client-1');
    expect(keepB).not.toHaveBeenCalled();
  });

  it('resolves receipts for pending replacement and reused refs without switching current owner', () => {
    const registry = new QueuedAttachmentOwnershipRegistry();
    const ownerA = registry.register('session-1', 'client-1', undefined, {
      parts: [{
        refs: ['cindy-media://blobs/a.png'],
        cleanup: vi.fn(),
        receipt: { kind: 'media', url: 'cindy-media://blobs/a.png', refId: 'ref-a' },
      }],
    });
    registry.activateCurrentOwner('session-1', 'client-1', ownerA!);
    const ownerB = registry.register('session-1', 'client-1', undefined, {
      parts: [{
        refs: ['cindy-media://blobs/b.png'],
        cleanup: vi.fn(),
        receipt: { kind: 'cache', url: 'cindy-media://blobs/b.png' },
      }],
    });

    expect(registry.getReceiptsForRefs(
      'session-1',
      'client-1',
      new Set(['cindy-media://blobs/b.png']),
      ownerB,
    )).toEqual([{ kind: 'cache', url: 'cindy-media://blobs/b.png' }]);

    expect(registry.getReceiptsForRefs(
      'session-1',
      'client-1',
      new Set(['cindy-media://blobs/a.png', 'cindy-media://blobs/b.png']),
      ownerB,
    )).toEqual([
      { kind: 'cache', url: 'cindy-media://blobs/b.png' },
      { kind: 'media', url: 'cindy-media://blobs/a.png', refId: 'ref-a' },
    ]);

    expect(registry.getCurrentOwnerId('session-1', 'client-1')).toBe(ownerA);
  });
});
