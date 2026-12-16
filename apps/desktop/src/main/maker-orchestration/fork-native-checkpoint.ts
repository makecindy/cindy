import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  forkSession as forkClaudeSession,
  InMemorySessionStore,
  type SessionStoreEntry,
} from '@anthropic-ai/claude-agent-sdk';
import type { sessions } from '../localDb/schema';
import { readAccountBinding, readBoundClaudeConfigDir } from '../subscription-accounts/store';
import { app } from 'electron';
import { getCodexHome } from '../maker-host/codex-home-path';
import { readCodexThreadStorageReadOnly } from '../maker-host/codex-thread-storage';
import {
  codexForkPrefix,
  materializeCodexForkHistory,
  nativePrefixFile,
  piForkPrefix,
} from './fork-native-prefix';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile';
import { throwIpcError } from '../utils/ipcValidate';
import {
  defaultClaudeConfigDirCandidates,
  isSyntheticClaudeBlockUuid,
  parseClaudeAgentMeta,
} from './claudeTranscriptAnchors';

function unavailable(reason: string): never {
  return throwIpcError('PRECONDITION_FAILED', '[TEAM_FORK_UNAVAILABLE] ' + reason);
}

export function assertCheckpointNativeSource(
  source: typeof sessions.$inferSelect,
  allowPluginHandoff = false,
  emptyAtCut = false,
) {
  const pluginHandoff = source.agentKind === 'acp' && (allowPluginHandoff || emptyAtCut);
  if (source.agentKind === 'acp' && !pluginHandoff) unavailable('ACP_CHECKPOINT');
  if (
    (!pluginHandoff &&
      (!['cc', 'pi', 'codex'].includes(source.agentKind) ||
        (!emptyAtCut && !source.sdkSessionId))) ||
    !source.workingDir ||
    source.remoteHostId ||
    source.agentDeviceId ||
    source.orcaRemoteLead ||
    source.worktreePath ||
    source.planModeEnabled ||
    source.extraDirs !== '[]' ||
    source.writableDirs !== '[]' ||
    (source.agentKind === 'cc' &&
      source.sdkSessionId &&
      readBoundClaudeConfigDir(source.sdkSessionId)) ||
    (source.agentKind === 'codex' &&
      ['task:' + source.id, 'native:' + source.sdkSessionId].some((key) => {
        const account = readAccountBinding(key, 'openai');
        return account && account.accountId !== 'default';
      })) ||
    (!emptyAtCut &&
      !pluginHandoff &&
      source.agentKind !== 'pi' &&
      !/^[0-9a-f-]{36}$/i.test(source.sdkSessionId ?? ''))
  )
    unavailable('LOCAL_NATIVE_ONLY');
}

export type RecordedAnchor = {
  piTimestamp?: number;
  threadId?: string;
  turnId?: string;
  id: string;
  uuid: string | null;
  sdkSessionId: string | null;
};
export async function forkClaudeHistoryPrefix(
  file: string,
  nativeId: string,
  dir: string,
  uuid: string,
) {
  const bytes = await readBoundedFileNoFollow(file, 64 * 1024 * 1024, {
    rejectHardLinks: true,
    nonBlocking: true,
  });
  if (!bytes) unavailable('NATIVE_HISTORY');
  const entries: SessionStoreEntry[] = [];
  let found = false;
  for (const line of bytes.toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line) as SessionStoreEntry;
    if (entry.sessionId && entry.sessionId !== nativeId) unavailable('NATIVE_HISTORY');
    if (entry.isSidechain || (entry.type === 'system' && entry.subtype === 'compact_boundary'))
      unavailable('NATIVE_HISTORY');
    entries.push(entry);
    if (entry.uuid === uuid) {
      const message = entry.message as { stop_reason?: string; content?: unknown } | undefined;
      if (
        entry.type !== 'assistant' ||
        message?.stop_reason === 'tool_use' ||
        (Array.isArray(message?.content) &&
          message.content.some((block) => block?.type === 'tool_use'))
      )
        unavailable('NATIVE_HISTORY');
      found = true;
      break;
    }
  }
  if (!found) unavailable('NATIVE_HISTORY');
  const store = new InMemorySessionStore();
  const key = { projectKey: dir.replace(/[^a-zA-Z0-9]/g, '-'), sessionId: nativeId };
  await store.append(key, entries);
  const child = await forkClaudeSession(nativeId, {
    sessionStore: store,
    dir,
    upToMessageId: uuid,
  });
  const result = await store.load({ ...key, sessionId: child.sessionId });
  if (!result || nativeId === child.sessionId) unavailable('NATIVE_HISTORY');
  const uuidMap: Array<[string, string]> = [];
  for (const row of result) {
    const origin = row.forkedFrom as { sessionId?: string; messageUuid?: string } | undefined;
    if (origin?.sessionId === nativeId && origin.messageUuid && typeof row.uuid === 'string') {
      uuidMap.push([origin.messageUuid, row.uuid]);
    }
  }
  if (!uuidMap.some(([id]) => id === uuid)) unavailable('NATIVE_HISTORY');
  return {
    nativeId: child.sessionId,
    uuidMap,
    bytes: result.map((row) => JSON.stringify(row) + '\n').join(''),
  };
}

async function prepareNative(
  kind: string,
  sourceId: string,
  workingDir: string,
  raw: string | null,
  recorded: RecordedAnchor,
) {
  if (kind === 'codex') {
    const meta = JSON.parse(raw ?? '{}');
    if (
      !recorded.turnId ||
      recorded.threadId !== sourceId ||
      meta.turnCompleted !== true ||
      meta.nativeForkAnchor?.id !== recorded.turnId ||
      meta.nativeForkAnchor?.sdkSessionId !== sourceId
    )
      unavailable('NATIVE_HISTORY');
    const root = await fs.realpath(path.join(getCodexHome(), 'sessions'));
    const locate = async (id: string) => {
      const storage = await readCodexThreadStorageReadOnly(id);
      if (!storage?.rolloutPath || !(await fs.lstat(storage.rolloutPath)).isFile())
        unavailable('NATIVE_HISTORY');
      const file = await fs.realpath(storage.rolloutPath);
      if (!validCodexPath(file, root) || !file.endsWith('-' + id + '.jsonl'))
        unavailable('NATIVE_HISTORY');
      return file;
    };
    const source = await locate(sourceId);
    const lines = await materializeCodexForkHistory(
      await nativePrefixFile(source),
      sourceId,
      workingDir,
      async (id) => nativePrefixFile(await locate(id)),
    );
    const native = codexForkPrefix(lines, sourceId, recorded.turnId, workingDir);
    return {
      ...native,
      file: source.slice(0, -(sourceId.length + 6)) + native.nativeId + '.jsonl',
    };
  }
  if (kind === 'pi') {
    const root = await fs.realpath(path.join(app.getPath('userData'), 'pi-agent-home', 'sessions'));
    const source = await fs.realpath(sourceId);
    if (!(await fs.lstat(sourceId)).isFile()) unavailable('NATIVE_HISTORY');
    const rel = path.relative(root, source);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !sourceId.endsWith('.jsonl'))
      unavailable('NATIVE_HISTORY');
    const native = piForkPrefix(await nativePrefixFile(source), recorded, workingDir, root);
    return { ...native, file: native.nativeId };
  }
  const meta = parseClaudeAgentMeta(raw);
  if (
    meta.uuid !== recorded.uuid ||
    (meta.sdkSessionId ?? null) !== recorded.sdkSessionId ||
    (meta.sdkSessionId && meta.sdkSessionId !== sourceId)
  )
    unavailable('NATIVE_HISTORY');
  if (!meta.uuid || isSyntheticClaudeBlockUuid(meta.uuid)) unavailable('NATIVE_HISTORY');
  const realDir = await fs.realpath(workingDir);
  const projectKey = realDir.normalize('NFC').replace(/[^a-zA-Z0-9]/g, '-');
  const root = await fs
    .realpath(path.join(defaultClaudeConfigDirCandidates()[0]!, 'projects'))
    .catch(() => unavailable('NATIVE_HISTORY'));
  const directory = path.join(root, projectKey);
  if ((await fs.realpath(directory).catch(() => null)) !== directory) unavailable('NATIVE_HISTORY');
  const transcript = path.join(directory, sourceId + '.jsonl');
  const native = await forkClaudeHistoryPrefix(transcript, sourceId, realDir, meta.uuid).catch(() =>
    unavailable('NATIVE_HISTORY'),
  );
  return { ...native, file: path.join(directory, native.nativeId + '.jsonl') };
}

function validCodexPath(file: string, root: string) {
  const rel = path.relative(root, file).split(path.sep).join('/');
  return /^\d{4}\/\d{2}\/\d{2}\/rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-[a-f0-9-]{36}\.jsonl$/.test(
    rel,
  );
}

export async function isTeamEngineFile(file: string) {
  const pi = await fs
    .realpath(path.join(app.getPath('userData'), 'pi-agent-home', 'sessions'))
    .catch(() => null);
  if (path.dirname(file) === pi && /^[a-f0-9-]{36}\.jsonl$/.test(path.basename(file))) return true;
  const codex = await fs.realpath(path.join(getCodexHome(), 'sessions')).catch(() => null);
  return codex !== null && validCodexPath(file, codex);
}

export async function stageCheckpointNativeFork(
  source: { agentKind: string; sdkSessionId: string | null; workingDir: string | null },
  rows: readonly { rowid: number; role: string; id: string; agentMeta: string | null }[],
  recorded: RecordedAnchor | null,
  watermark: number,
) {
  const last = rows.at(-1);
  if (
    !source.sdkSessionId ||
    !source.workingDir ||
    !recorded ||
    last?.id !== recorded.id ||
    last.role !== 'assistant' ||
    rows.some(
      (row) =>
        row.rowid > watermark || row.role === 'agent_switch' || row.role === 'context_rebuild',
    )
  )
    unavailable('NATIVE_HISTORY');
  return prepareNative(
    source.agentKind,
    source.sdkSessionId,
    source.workingDir,
    last.agentMeta,
    recorded,
  ).catch(() => unavailable('NATIVE_HISTORY'));
}
