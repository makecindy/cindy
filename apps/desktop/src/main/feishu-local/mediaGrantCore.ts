import { getDbClient } from '../localDb/client/current.js';
import { chatAttachmentOrigin } from '../cindy-media/attachmentGrantGate.js';
import { hasGhostToolGrant, hasRef, type LedgerDb } from '../cindy-media/ledger.js';

export interface ManagedMediaBinding {
  ownerKey: string;
  assertCurrent(): void;
}

export interface ManagedMediaGrantDeps {
  db: LedgerDb;
  chatAttachmentOrigin(hash: string, db: LedgerDb): Promise<'user' | 'tool' | null>;
  hasRef(
    params: { hash: string; refKind: 'ghost-grant'; refId: string; originKind: 'user' },
    db: LedgerDb,
  ): Promise<boolean>;
  hasGhostToolGrant(params: { hash: string; ghostId: string }, db: LedgerDb): Promise<boolean>;
}

const FEISHU_LOCAL_MEDIA_GHOST_ID = 'feishu-local-cli';

function defaultDeps(): ManagedMediaGrantDeps {
  return {
    db: getDbClient().drizzle as LedgerDb,
    chatAttachmentOrigin,
    hasRef,
    hasGhostToolGrant,
  };
}

function assertOwner(binding: ManagedMediaBinding | undefined): asserts binding is ManagedMediaBinding {
  if (!binding) throw new Error('MEDIA_OWNER_BINDING_REQUIRED');
  try {
    binding.assertCurrent();
  } catch {
    throw new Error('MEDIA_OWNER_CHANGED');
  }
}

export async function assertManagedImageGrant(
  resolved: { blobHash?: string },
  binding: ManagedMediaBinding | undefined,
  deps?: ManagedMediaGrantDeps,
): Promise<void> {
  assertOwner(binding);
  const active = deps ?? defaultDeps();
  assertOwner(binding);
  if (!resolved.blobHash) {
    assertOwner(binding);
    throw new Error('MEDIA_NOT_GRANTED');
  }
  const hash = resolved.blobHash;
  const origin = await active.chatAttachmentOrigin(hash, active.db);
  assertOwner(binding);
  if (origin) return;

  const userGranted = await active.hasRef({
    hash,
    refKind: 'ghost-grant',
    refId: FEISHU_LOCAL_MEDIA_GHOST_ID,
    originKind: 'user',
  }, active.db);
  assertOwner(binding);
  if (userGranted) return;

  const toolGranted = await active.hasGhostToolGrant({
    hash,
    ghostId: FEISHU_LOCAL_MEDIA_GHOST_ID,
  }, active.db);
  assertOwner(binding);
  if (toolGranted) return;

  assertOwner(binding);
  throw new Error('MEDIA_NOT_GRANTED');
}
