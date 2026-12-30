import { createHash } from 'node:crypto';

import type { InstalledGhost } from '../../shared/ghost.js';

export interface GhostOauthReconnectHints {
  isEmpty(): boolean;
  matches(accountKey: string, readCredential: () => string | null): boolean;
  record(accountKey: string, credential: string): void;
  clear(accountKey: string): boolean;
  relocate(fromPrefix: string, toPrefix: string): void;
}

const digest = (credential: string) => createHash('sha256').update(credential).digest('hex');

function createReconnectHints(): GhostOauthReconnectHints {
  const rejected = new Map<string, string>();
  return {
    isEmpty: () => rejected.size === 0,
    matches(accountKey, readCredential) {
      const expected = rejected.get(accountKey);
      if (expected === undefined) return false;
      const credential = readCredential();
      return credential !== null && digest(credential) === expected;
    },
    record(accountKey, credential) {
      rejected.set(accountKey, digest(credential));
    },
    clear: accountKey => rejected.delete(accountKey),
    relocate(fromPrefix, toPrefix) {
      if (fromPrefix === toPrefix) return;
      for (const [key, value] of [...rejected]) {
        if (!key.startsWith(fromPrefix)) continue;
        rejected.delete(key);
        rejected.set(toPrefix + key.slice(fromPrefix.length), value);
      }
    },
  };
}

const hintsByOwnerDirectory = new Map<string, GhostOauthReconnectHints>();

export function ghostOauthReconnectHintsFor(ownerDirectory: string): GhostOauthReconnectHints {
  let hints = hintsByOwnerDirectory.get(ownerDirectory);
  if (!hints) {
    hints = createReconnectHints();
    hintsByOwnerDirectory.set(ownerDirectory, hints);
  }
  return hints;
}

export function withoutReconnectSuggestions(ghosts: InstalledGhost[]): InstalledGhost[] {
  return ghosts.map(ghost => {
    if (!ghost.oauthReauthorizationSuggested) return ghost;
    const { oauthReauthorizationSuggested: _suggestion, ...rest } = ghost;
    return rest;
  });
}

export function formatOauthReconnectSuggestion(reused: boolean): string {
  return reused
    ? '此账号可能需要重新连接，请在提供该账号的插件中操作，也可稍后重试'
    : '此账号可能需要重新连接，请到主界面侧边栏「插件」的本插件详情页重新连接，也可稍后重试';
}
