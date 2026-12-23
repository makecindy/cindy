import { randomUUID } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findClaudeSessionJsonl, sanitizeClaudeProjectKey } from '@cindy/maker-core';
import { defaultClaudeConfigDirCandidates } from '../maker-orchestration/claudeTranscriptAnchors';
import { pinnedOwnAccount, providerAccounts, resolveSubscriptionPoolProvider } from '../subscription-accounts/placement.js';
import {
  accountDirectory,
  readAccountBinding,
  readBoundClaudeConfigDir,
  readPool,
  writeAccountBindings,
} from '../subscription-accounts/store.js';
import type {
  CodexThreadStateDump,
  ImportSharedCodexThreadParams,
  ImportSharedCodexThreadResult,
} from '../maker-host/codexLocalSessionsCore.js';
import { migrationNativeContext } from '../session-share/migrationNativeContext';
import { writeMigratedTranscript } from '../session-share/migrationTranscriptWriter';
import {
  claudeOwnerFromManifestValue,
  readClaudeConfigDirOwnerDigest,
  readClaudeTranscriptOwner,
  type ClaudeTranscriptOwner,
} from './claudeSessionOwner';
import { claudeConfigDir } from './controller/projectFiles';
import {
  NATIVE_HISTORY_ACCOUNT_MISMATCH,
  type NativeHistoryStorage,
  type NativeHistoryTransferContext,
} from './nativeHistoryTransfer';

export interface NativeHistoryCodexPorts {
  readThreadStorage(threadId: string): Promise<{ historyHome: string; sqliteHome: string; rolloutPath?: string } | undefined>;
  dumpStateRows(threadId: string, storage?: { sqliteHome: string; rolloutPath?: string }): Promise<CodexThreadStateDump>;
  importThread(params: ImportSharedCodexThreadParams): Promise<ImportSharedCodexThreadResult>;
  removeThread(threadId: string, written: ImportSharedCodexThreadResult): Promise<void>;
}

interface ClaudeRestoreTarget {
  configDir: string;
  bindAccountId?: string;
  bindVia?: string;
}

export interface NativeHistoryStorageDeps {
  home?: string;
  env?: NodeJS.ProcessEnv;
}

function accountConfigDir(accountId: string, deps?: NativeHistoryStorageDeps): string {
  if (accountId === 'default') return claudeConfigDir(deps?.env, deps?.home);
  return accountDirectory('anthropic', accountId);
}

async function resolveClaudeRestoreTarget(
  owner: ClaudeTranscriptOwner,
  context: NativeHistoryTransferContext | undefined,
  deps?: NativeHistoryStorageDeps,
): Promise<ClaudeRestoreTarget> {
  if (owner.kind === 'unknown') throw new Error(NATIVE_HISTORY_ACCOUNT_MISMATCH);
  const requestedProvider = typeof context?.providerId === 'string' && context.providerId.trim().length > 0
    ? context.providerId.trim()
    : null;
  const poolRef = resolveSubscriptionPoolProvider(requestedProvider ?? 'anthropic');
  const nonAnthropicProvider = requestedProvider !== null
    && requestedProvider !== 'anthropic'
    && poolRef?.kind !== 'anthropic';
  const defaultDir = claudeConfigDir(deps?.env, deps?.home);
  if (nonAnthropicProvider) {
    if (owner.kind === 'account') throw new Error(NATIVE_HISTORY_ACCOUNT_MISMATCH);
    return { configDir: defaultDir };
  }
  const pool = readPool('anthropic');
  const configReadOptions = { home: deps?.home ?? os.homedir(), env: deps?.env ?? process.env };
  if (!pool || !poolRef || poolRef.kind !== 'anthropic') {
    if (owner.kind === 'account') {
      const localDigest = await readClaudeConfigDirOwnerDigest(defaultDir, configReadOptions);
      if (localDigest !== owner.digest) throw new Error(NATIVE_HISTORY_ACCOUNT_MISMATCH);
    }
    return { configDir: defaultDir };
  }
  if (pool.disconnected && poolRef.providerId === 'anthropic') {
    throw new Error(NATIVE_HISTORY_ACCOUNT_MISMATCH);
  }
  const own = pinnedOwnAccount(poolRef);
  const eligible = own
    ? pool.accounts.filter(account => account.id === own)
    : providerAccounts('anthropic', pool.accounts, poolRef.providerId);
  const active = eligible.filter(account => !account.paused);
  const bindVia = poolRef.providerId !== 'anthropic' ? poolRef.providerId : undefined;
  const taskBinding = context?.taskSessionId
    ? readAccountBinding(`task:${context.taskSessionId}`, 'anthropic')
    : undefined;
  const pinnedAccountId = taskBinding?.accountId ?? own;
  if (pinnedAccountId) {
    const account = active.find(entry => entry.id === pinnedAccountId);
    if (!account) throw new Error(NATIVE_HISTORY_ACCOUNT_MISMATCH);
    const configDir = accountConfigDir(account.id, deps);
    if (owner.kind === 'account') {
      const digest = await readClaudeConfigDirOwnerDigest(configDir, configReadOptions);
      if (digest !== owner.digest) throw new Error(NATIVE_HISTORY_ACCOUNT_MISMATCH);
    }
    return { configDir, bindAccountId: account.id, ...(bindVia ? { bindVia } : {}) };
  }
  if (owner.kind === 'account') {
    for (const account of active) {
      const configDir = accountConfigDir(account.id, deps);
      const digest = await readClaudeConfigDirOwnerDigest(configDir, configReadOptions);
      if (digest === owner.digest) {
        return { configDir, bindAccountId: account.id, ...(bindVia ? { bindVia } : {}) };
      }
    }
    throw new Error(NATIVE_HISTORY_ACCOUNT_MISMATCH);
  }
  const defaultAccount = active.find(account => account.id === 'default');
  if (defaultAccount) {
    return { configDir: accountConfigDir('default', deps), bindAccountId: 'default', ...(bindVia ? { bindVia } : {}) };
  }
  if (active.length === 1) {
    return {
      configDir: accountConfigDir(active[0]!.id, deps),
      bindAccountId: active[0]!.id,
      ...(bindVia ? { bindVia } : {}),
    };
  }
  throw new Error(NATIVE_HISTORY_ACCOUNT_MISMATCH);
}

export function createNativeHistoryStorage(
  userDataDir: string,
  codex: NativeHistoryCodexPorts,
  deps?: NativeHistoryStorageDeps,
): NativeHistoryStorage {
  return {
    async locate(kind, nativeId, checkpoint) {
      if (kind !== 'pi' && !/^[a-f0-9-]{36}$/i.test(nativeId)) throw new Error('NATIVE_HISTORY_INVALID_ID');
      if (kind === 'claude-code') {
        let file: string | null = null;
        const boundDir = readBoundClaudeConfigDir(nativeId);
        for (const dir of boundDir ? [boundDir] : defaultClaudeConfigDirCandidates()) {
          file = await findClaudeSessionJsonl(nativeId, undefined, path.join(dir, 'projects'));
          if (file) break;
        }
        if (!file) throw new Error('NATIVE_HISTORY_MISSING');
        return { file };
      }
      if (kind === 'codex') {
        const storage = await codex.readThreadStorage(nativeId);
        const { rolloutPath, ...state } = await codex.dumpStateRows(nativeId, storage);
        if (!rolloutPath) throw new Error('NATIVE_HISTORY_MISSING');
        return { file: rolloutPath, state };
      }
      const root = await fs.realpath(checkpoint
        ? path.join(userDataDir, 'pi-agent-home', 'sessions')
        : path.join(userDataDir, 'pi-agent-home'));
      const file = await fs.realpath(nativeId);
      const relative = path.relative(root, file);
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || !file.endsWith('.jsonl')) throw new Error('NATIVE_HISTORY_INVALID_ID');
      return { file };
    },
    async prepareImport(manifest, context, assertCurrent) {
      if (manifest.kind !== 'claude-code') return;
      assertCurrent();
      await resolveClaudeRestoreTarget(claudeOwnerFromManifestValue(manifest.claudeOwner), context, deps);
      assertCurrent();
    },
    async restore(file, manifest, workingDir, assertCurrent, transferContext) {
      const context = migrationNativeContext(randomUUID(), [manifest.nativeId]);
      const nativeId = context.id(manifest.nativeId);
      assertCurrent();
      if (manifest.kind === 'codex') {
        const updatedAt = Date.now();
        const timestamp = new Date(updatedAt).toISOString().slice(0, 19).replaceAll(':', '-');
        const written = await codex.importThread({
          migration: true, threadId: nativeId,
          stateRows: context.stateRows(manifest.state ?? { threads: [], threadDynamicTools: [], threadSpawnEdges: [] }),
          rolloutBuffer: null,
          writeRollout: target => writeMigratedTranscript(createReadStream(file), target, { context, agent: 'codex' }, assertCurrent),
          rolloutFilename: `rollout-${timestamp}-${nativeId}.jsonl`, newCwd: workingDir, title: '', updatedAt,
        });
        try {
          assertCurrent();
          if (!written.rolloutPath || (manifest.state?.threads.length && !written.statePresent)) {
            throw new Error('NATIVE_HISTORY_INCOMPLETE');
          }
          return nativeId;
        } catch (error) { await codex.removeThread(nativeId, written); throw error; }
      }
      if (manifest.kind === 'claude-code') {
        const fileOwner = await readClaudeTranscriptOwner(file);
        assertCurrent();
        if (manifest.claudeOwner !== undefined) {
          const declared = claudeOwnerFromManifestValue(manifest.claudeOwner);
          if (declared.kind !== fileOwner.kind
            || (declared.kind === 'account' && fileOwner.kind === 'account' && declared.digest !== fileOwner.digest)) {
            throw new Error(NATIVE_HISTORY_ACCOUNT_MISMATCH);
          }
        }
        const restoreTarget = await resolveClaudeRestoreTarget(fileOwner, transferContext, deps);
        assertCurrent();
        const target = path.join(restoreTarget.configDir, 'projects', sanitizeClaudeProjectKey(workingDir), `${nativeId}.jsonl`);
        await writeMigratedTranscript(createReadStream(file), target, { context, agent: 'cc' }, assertCurrent);
        if (restoreTarget.bindAccountId) {
          try {
            assertCurrent();
            await writeAccountBindings(
              [`native:${nativeId}`],
              'anthropic',
              restoreTarget.bindAccountId,
              restoreTarget.bindVia,
              assertCurrent,
            );
          } catch (error) {
            await fs.rm(target, { force: true }).catch(() => {});
            throw error;
          }
        }
        return nativeId;
      }
      const target = path.join(userDataDir, 'pi-agent-home', 'sessions', `relocated-${nativeId}.jsonl`);
      await writeMigratedTranscript(createReadStream(file), target,
        { agent: 'pi', sessionId: nativeId, cwd: workingDir }, assertCurrent);
      return target;
    },
  };
}
