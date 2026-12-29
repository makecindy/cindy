type Claim = { owner: string; lists: readonly unknown[] };

const preparing = new Set<Claim>();
const publishing = new Set<Claim>();

function reserve(active: Set<Claim>, owner: string, lists: readonly unknown[]) {
  const claim = { owner, lists };
  active.add(claim);
  return () => { active.delete(claim); };
}

export function retainGroupPreparation(ownerRoot: string, attachments: readonly unknown[]) {
  return reserve(preparing, ownerRoot, [attachments]);
}

export function retainGroupPublication(ownerId: string, lists: readonly unknown[]) {
  return reserve(publishing, ownerId, lists);
}

export function* groupAttachmentLinks(...lists: unknown[]) {
  for (const list of lists) {
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw new Error('Invalid group attachment list');
    for (const item of list) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Invalid group attachment');
      for (const name of ['path', 'remoteStagedPath', 'stagedPath', 'url', 'annotationSourceUrl']) {
        const value = item[name];
        if (value == null) continue;
        if (typeof value !== 'string') throw new Error('Invalid group attachment link');
        if (value) yield value;
      }
    }
  }
}

export function* pendingGroupAttachments(ownerRoot: string, ownerId: string) {
  for (const claim of preparing) if (claim.owner === ownerRoot) yield* groupAttachmentLinks(...claim.lists);
  for (const claim of publishing) if (claim.owner === ownerId) yield* groupAttachmentLinks(...claim.lists);
}
