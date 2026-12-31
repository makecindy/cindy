import type { ArchiveProtection } from './eligibility.js';
import type { RemoteSubscriptionArchiveProtection } from '../device-link/subscriptions.js';

export interface RemoteArchiveProtectionSource {
  readRemoteSubscriptionProtection(): RemoteSubscriptionArchiveProtection;
  readHostDraftSessionKeys(): readonly string[];
}

export function mergeRemoteArchiveProtection(
  local: {
    ready: boolean;
    viewed: ReadonlySet<string>;
    drafts: ReadonlySet<string>;
  },
  source: RemoteArchiveProtectionSource,
): ArchiveProtection {
  const viewed = new Set(local.viewed);
  const drafts = new Set(local.drafts);
  let remoteUnknown = false;

  try {
    const remote = source.readRemoteSubscriptionProtection();
    for (const sessionId of remote.viewed) viewed.add(sessionId);
    if (remote.remoteUnknown) remoteUnknown = true;
  } catch {
    remoteUnknown = true;
  }

  try {
    const hostDrafts = source.readHostDraftSessionKeys();
    for (const sessionId of hostDrafts) drafts.add(sessionId);
  } catch {
    remoteUnknown = true;
  }

  return { ready: local.ready, viewed, drafts, remoteUnknown };
}
