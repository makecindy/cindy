import { lstatSync, readdirSync } from 'node:fs';
import path from 'node:path';

import type { SubscriptionProvider } from '../../shared/subscriptionAccounts.js';
import { accountProviderId, resolveSubscriptionPoolProvider } from './placement.js';
import { accountDirectory, readAccountBinding, readPool } from './store.js';

export function isSafeClaudeSessionId(sessionId: string): boolean {
  return (
    sessionId.length > 0 &&
    sessionId !== '.' &&
    sessionId !== '..' &&
    !sessionId.includes('/') &&
    !sessionId.includes('\\') &&
    !sessionId.includes('\0')
  );
}

export function hasClaudeTranscriptInDirectory(configDir: string, sessionId: string): boolean {
  if (!isSafeClaudeSessionId(sessionId)) return false;
  const projectsRoot = path.join(configDir, 'projects');
  let rootStat;
  try {
    rootStat = lstatSync(projectsRoot);
  } catch {
    return false;
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return false;
  let entries;
  try {
    entries = readdirSync(projectsRoot, { withFileTypes: true });
  } catch {
    return false;
  }
  const filename = `${sessionId}.jsonl`;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const candidate = path.join(projectsRoot, entry.name, filename);
    try {
      const stat = lstatSync(candidate);
      if (stat.isFile() && !stat.isSymbolicLink()) return true;
    } catch {
    }
  }
  return false;
}

export function findUnboundClaudeHistoryAccount(resumeSessionId: string): string | undefined {
  if (!isSafeClaudeSessionId(resumeSessionId)) return undefined;
  const pool = readPool('anthropic');
  if (!pool || pool.accounts.some((account) => account.id === 'default')) return undefined;
  const matches: string[] = [];
  for (const account of pool.accounts) {
    if (account.paused) continue;
    if (pool.disconnected && accountProviderId('anthropic', account.id) === 'anthropic') continue;
    let dir: string;
    try {
      dir = accountDirectory('anthropic', account.id, 'history');
    } catch {
      continue;
    }
    if (hasClaudeTranscriptInDirectory(dir, resumeSessionId)) {
      matches.push(account.id);
      if (matches.length > 1) return undefined;
    }
  }
  return matches.length === 1 ? matches[0] : undefined;
}

export function usableClaudeImportAccountDirectory(accountId: string): string | null {
  const pool = readPool('anthropic');
  const account = pool?.accounts.find((candidate) => candidate.id === accountId);
  if (!pool || !account || account.paused) return null;
  if (pool.disconnected && accountProviderId('anthropic', account.id) === 'anthropic') return null;
  try {
    return accountDirectory('anthropic', account.id, 'execution');
  } catch {
    return null;
  }
}

export interface SubscriptionAccountUnavailableDiagnostics {
  provider: SubscriptionProvider | null;
  missingBindingKeys: Array<'task' | 'native'>;
  poolAccountCount: number;
  transcriptInAccountDir: boolean | null;
  transcriptMatchingAccounts?: number;
}

export function describeSubscriptionAccountUnavailable(input: {
  sessionId: string;
  providerId?: string | null;
  agentKind?: string | null;
  resumeSessionId?: string | null;
}): SubscriptionAccountUnavailableDiagnostics {
  const resumeSessionId = input.resumeSessionId?.trim() || null;
  let provider: SubscriptionProvider | null = null;
  try {
    const ref = input.providerId ? resolveSubscriptionPoolProvider(input.providerId) : null;
    provider = ref?.kind
      ?? (input.agentKind === 'claude-code' || input.agentKind === 'cc'
        ? 'anthropic'
        : input.agentKind === 'codex' || input.agentKind === 'pi'
          ? 'openai'
          : null);
  } catch {
    provider = input.agentKind === 'claude-code' || input.agentKind === 'cc'
      ? 'anthropic'
      : input.agentKind === 'codex' || input.agentKind === 'pi'
        ? 'openai'
        : null;
  }
  if (!provider) {
    return {
      provider: null,
      missingBindingKeys: [],
      poolAccountCount: 0,
      transcriptInAccountDir: null,
    };
  }
  const missingBindingKeys: Array<'task' | 'native'> = [];
  let taskAccountId: string | undefined;
  let nativeAccountId: string | undefined;
  try {
    taskAccountId = readAccountBinding(`task:${input.sessionId}`, provider)?.accountId;
    if (!taskAccountId) missingBindingKeys.push('task');
    if (resumeSessionId) {
      nativeAccountId = readAccountBinding(`native:${resumeSessionId}`, provider)?.accountId;
      if (!nativeAccountId) missingBindingKeys.push('native');
    }
  } catch {
  }
  let pool: ReturnType<typeof readPool> = null;
  try {
    pool = readPool(provider);
  } catch {
    pool = null;
  }
  const poolAccountCount = pool?.accounts.length ?? 0;
  let transcriptInAccountDir: boolean | null = null;
  let transcriptMatchingAccounts: number | undefined;
  if (provider === 'anthropic' && resumeSessionId) {
    const currentAccountId = taskAccountId
      ?? nativeAccountId
      ?? (pool?.accounts.some((account) => account.id === 'default') ? 'default' : undefined);
    if (currentAccountId) {
      try {
        const dir = accountDirectory('anthropic', currentAccountId, 'history');
        transcriptInAccountDir = hasClaudeTranscriptInDirectory(dir, resumeSessionId);
      } catch {
        transcriptInAccountDir = false;
      }
    } else {
      let matching = 0;
      for (const account of pool?.accounts ?? []) {
        if (account.paused) continue;
        try {
          const dir = accountDirectory('anthropic', account.id, 'history');
          if (hasClaudeTranscriptInDirectory(dir, resumeSessionId)) matching += 1;
        } catch {
        }
      }
      transcriptMatchingAccounts = matching;
      transcriptInAccountDir = false;
    }
  }
  return {
    provider,
    missingBindingKeys,
    poolAccountCount,
    transcriptInAccountDir,
    ...(transcriptMatchingAccounts !== undefined ? { transcriptMatchingAccounts } : {}),
  };
}
