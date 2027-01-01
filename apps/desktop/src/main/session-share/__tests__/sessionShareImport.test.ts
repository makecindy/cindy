import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { promises as fsp } from 'node:fs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import JSZip from 'jszip';
import { createCodexLocalSessions, type ImportSharedCodexThreadParams } from '../../maker-host/codexLocalSessionsCore';
import { sanitizeClaudeProjectKey } from '@cindy/maker-core';
import { migrationNativeContext } from '../migrationNativeContext';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { DB_TRANSPORT_OUTCOME_UNKNOWN } from '../../localDb/client/DbTransport.js';

const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'xdtshare-import-test-'));
const projectsRoot = path.join(tmpRoot, 'claude-home', 'projects');
const newWorkdir = path.join(tmpRoot, 'their-proj');
const sharedMediaRoot = path.join(tmpRoot, 'shared-media');
const piSessionsRoot = path.join(tmpRoot, 'pi-agent-home', 'sessions', 'shared');

const dbMock = vi.hoisted(() => ({
  conflictRow: null as { id: string; status?: string } | null,
  conflictForResumeId: null as string | null,
  conflictGraphRows: [] as Array<{ id: string; status: 'active' | 'archived' }>,
  queryCalls: [] as Array<{ sql: string; params: unknown[] }>,
  txCalls: [] as Array<{ name: string; args: unknown }>,
  txError: null as Error | null,
  afterTxResolve: null as (() => void) | null,
  drizzle: { scope: 'stable-import-db' },
}));
const codexMock = vi.hoisted(() => ({
  importCalls: [] as unknown[],
  removeCalls: [] as unknown[],
  importResult: {
    rolloutPath: '',
    rolloutWritten: true,
    stateWritten: true,
    previousState: null as null | {
      dbPath: string;
      values: Record<string, string | number | null>;
    },
    statePresent: true,
  },
}));
const cindyMediaMock = vi.hoisted(() => ({
  ingestCalls: [] as Array<{ buffer: Buffer; mimeType: string; refs: Array<Record<string, unknown>> }>,
  removeSessionRefsCalls: [] as string[],
  removeSessionRefsIfDeletedCalls: [] as string[],
  removeSessionRefsErrorFor: null as string | null,
  ingestError: null as Error | null,
}));
const legacyImageMock = vi.hoisted(() => ({
  removeSessionCalls: [] as string[],
}));
const closeSharedTaskForTask = vi.hoisted(() => vi.fn());
vi.mock('../../device-link/sharedTaskRuntime.js', () => ({ closeSharedTaskForTask }));
const resolveNewTaskDefaultModelRoute = vi.hoisted(() =>
  vi.fn(async (agent: string) =>
    agent === 'codex'
      ? { model: 'gpt-6-astra', providerId: 'openai' }
      : { model: 'claude-opus-5-5', providerId: 'anthropic' },
  ),
);
vi.mock('../../maker-host/model-route-guard-live.js', () => ({ resolveNewTaskDefaultModelRoute }));

vi.mock('electron', () => ({
  app: { getPath: () => tmpRoot, getVersion: () => '9.9.9' },
}));
vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => ({
    drizzle: dbMock.drizzle,
    queryOne: async (sql: string, params: unknown[]) => {
      dbMock.queryCalls.push({ sql, params });
      if (dbMock.conflictForResumeId != null) {
        return params?.slice(1).includes(dbMock.conflictForResumeId)
          ? { id: 'existing-worker-session', status: 'active' }
          : undefined;
      }
      return dbMock.conflictRow ?? undefined;
    },
    query: async (sql: string, params: unknown[]) => {
      dbMock.queryCalls.push({ sql, params });
      if (
        typeof sql === 'string' &&
        (sql.includes('FROM orca_teams t') || sql.includes('WITH related_leads AS'))
      ) {
        return dbMock.conflictGraphRows;
      }
      return [];
    },
    tx: async (name: string, args: unknown) => {
      if (dbMock.txError) throw dbMock.txError;
      dbMock.txCalls.push({ name, args });
      dbMock.afterTxResolve?.();
      return { messageCount: (args as { messages: unknown[] }).messages.length };
    },
  }),
}));
vi.mock('../../localDb/dialogueWorkspace.js', () => ({
  ensureDialogueWorkspaceDir: (sessionId: string) => {
    const dir = path.join(tmpRoot, 'dialogues', sessionId);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  },
}));
vi.mock('../../maker-host/codex-local-sessions.js', () => ({
  importSharedCodexThread: async (params: unknown) => {
    codexMock.importCalls.push(params);
    return {
      ...codexMock.importResult,
      rolloutPath:
        codexMock.importResult.rolloutPath || path.join(tmpRoot, 'landed-rollout.jsonl'),
    };
  },
  removeSharedCodexThread: async (threadId: string, written: unknown) => {
    codexMock.removeCalls.push({ threadId, written });
  },
}));
vi.mock('../../maker-orchestration/claudeTranscriptAnchors.js', () => ({
  defaultClaudeConfigDirCandidates: () => [path.join(tmpRoot, 'claude-home')],
}));
vi.mock('../../imageCacheStore.desktop.js', () => ({
  getCacheRoot: () => path.join(tmpRoot, 'cc-agent', 'images'),
  getSessionDir: (sessionId: string) => path.join(tmpRoot, 'cc-agent', 'images', sessionId),
  removeSession: async (sessionId: string) => {
    legacyImageMock.removeSessionCalls.push(sessionId);
  },
  resolveSafe: (url: string) => {
    const parsed = new URL(url);
    const host = parsed.hostname;
    const filename = decodeURIComponent(parsed.pathname.slice(1));
    return {
      absPath: path.join(tmpRoot, 'cc-agent', 'images', host, filename),
      mimeType: 'image/png',
    };
  },
}));
vi.mock('../../videoCacheStore.js', () => ({
  resolveSafe: () => ({ absPath: path.join(tmpRoot, 'videos', 'v.mp4'), mimeType: 'video/mp4' }),
}));
vi.mock('../../modelCacheStore.js', () => ({
  resolveSafe: () => {
    throw new Error('unknown host');
  },
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../cindy-media/ingest.js', () => ({
  ingestMedia: async (params: { buffer: Buffer; mimeType: string; refs: Array<Record<string, unknown>> }) => {
    if (cindyMediaMock.ingestError) throw cindyMediaMock.ingestError;
    cindyMediaMock.ingestCalls.push(params);
    const { createHash: ch } = await import('node:crypto');
    const hash = ch('sha256').update(params.buffer).digest('hex');
    const ext = params.mimeType === 'audio/mpeg' ? '.mp3' : '.png';
    return {
      hash,
      ext,
      mimeType: params.mimeType,
      bytes: params.buffer.byteLength,
      url: `cindy-media://blobs/${hash}${ext}`,
      deduplicated: false,
      refIds: ['ref-1'],
    };
  },
}));
vi.mock('../../cindy-media/ledger.js', () => ({
  removeSessionRefs: async (sessionId: string) => {
    cindyMediaMock.removeSessionRefsCalls.push(sessionId);
    if (cindyMediaMock.removeSessionRefsErrorFor === sessionId) {
      throw new Error('media cleanup failed');
    }
    return 0;
  },
  removeSessionRefsIfDeleted: async (sessionId: string) => {
    cindyMediaMock.removeSessionRefsIfDeletedCalls.push(sessionId);
    if (cindyMediaMock.removeSessionRefsErrorFor === sessionId) {
      throw new Error('media cleanup failed');
    }
    return 0;
  },
}));
const worktreeMock = vi.hoisted(() => ({
  detect: null as null | {
    isGitRepo: boolean;
    isInsideWorktree: boolean;
    gitInstalled: boolean;
    repoRoot?: string;
    currentBranch?: string;
  },
  createResult: null as
    | null
    | { ok: true; meta: { path: string } }
    | { ok: false; error: { kind: string; message?: string } },
  suggestedName: 'imported-wt' as string | null,
  createCalls: [] as Array<{ sessionId: string; baseRepo: string; name: string; sourceBranch: string }>,
  removeCalls: [] as string[],
}));
vi.mock('../../worktree/WorktreeManager.js', () => ({
  detectCwd: async () =>
    worktreeMock.detect ?? { isGitRepo: false, isInsideWorktree: false, gitInstalled: true },
  suggestName: async () => worktreeMock.suggestedName ?? '',
  createWorktree: async (req: { sessionId: string; baseRepo: string; name: string; sourceBranch: string }) => {
    worktreeMock.createCalls.push(req);
    return worktreeMock.createResult ?? { ok: false, error: { kind: 'unknown', message: 'no mock' } };
  },
  removeWorktreeForSession: async (sessionId: string) => {
    worktreeMock.removeCalls.push(sessionId);
  },
}));
const sessionShareImportModule = await import('../sessionShareImport.js');
const {
  inspectShareFile,
  unlockShareDraft,
  cancelShareDraft,
  cleanupReplacedSessionMediaRefs,
} = sessionShareImportModule;
const mockedDbClientModule = await import('../../localDb/client/current.js');
const rawCommitShareImport = sessionShareImportModule.commitShareImport;
const commitShareImport = (
  opts: Parameters<typeof rawCommitShareImport>[0],
  migration?: Parameters<typeof rawCommitShareImport>[1]['migration'],
  ownerStorageKey = 'a'.repeat(20),
) =>
  rawCommitShareImport(opts, {
    migration,
    dbClient: mockedDbClientModule.getDbClient(),
    assertStillValid: () => undefined,
    refCompensationScope: {
      journalDir: path.join(tmpRoot, 'ref-compensation'),
      ownerStorageKey,
      assertStillValid: () => undefined,
    },
  });
const { buildLooseUrl } = await import('../mediaUrlRewrite.pure.js');
const { buildPlainFile, sealPayload } = await import('../xdtshareCrypto.js');

const OLD_SESSION_ID = 'old-session-id';
const SID = 'aaaaaaaa-1111-2222-3333-444444444444';
const PI_SID = 'pi-0123456789abcdef0123456789abcdef.jsonl';
const IMAGE_URL = `xdt-image://${OLD_SESSION_ID}/img-1.png`;

function blobUrlOf(bytes: Buffer, ext = '.png'): string {
  return `cindy-media://blobs/${createHash('sha256').update(bytes).digest('hex')}${ext}`;
}
const IMG1_BYTES = Buffer.from([1, 2, 3]);
const IMG2_BYTES = Buffer.from([7, 8, 9]);
const FILE_URL = `xdt-file://local/?path=${encodeURIComponent('/old/machine/doc.pdf')}`;

interface BundleOverrides {
  manifest?: Record<string, unknown>;
  session?: Record<string, unknown>;
  omitTranscript?: boolean;
  toolResult?: string;
  agentKind?: 'cc' | 'codex' | 'pi' | 'acp';
  providerId?: string | null;
  imageFilenameOverride?: string;
  extraImage?: string;
  blob?: { bytes: Buffer; urlHash?: string };
  looseAudio?: { bytes: Buffer };
  omitMessageAgentKind?: boolean;
  orcaWorker?: {
    agentKind: 'cc' | 'codex' | 'acp';
    providerId?: string | null;
    status?: 'idle' | 'running' | 'done' | 'error';
    snapshot?: Record<string, unknown>;
  };
}

const WORKER_SID = 'bbbbbbbb-1111-2222-3333-555555555555';
const sharedId = migrationNativeContext(`share-import:${'a'.repeat(20)}`, [SID, WORKER_SID, PI_SID]).id;

async function buildBundle(overrides: BundleOverrides = {}): Promise<Buffer> {
  const agentKind = overrides.agentKind ?? 'cc';
  const sdkSessionId = agentKind === 'pi' ? PI_SID : SID;
  const zip = new JSZip();
  const extraImageText = overrides.extraImage ? ` 祖先图 ${overrides.extraImage}` : '';
  const blobHash = overrides.blob
    ? (overrides.blob.urlHash ?? createHash('sha256').update(overrides.blob.bytes).digest('hex'))
    : null;
  const blobUrl = blobHash ? `cindy-media://blobs/${blobHash}.png` : null;
  const blobText = blobUrl ? ` 总仓图 ${blobUrl}` : '';
  const looseAudioUrl = overrides.looseAudio
    ? `xdt-audio://local/?path=${encodeURIComponent('/old/machine/voice.mp3')}`
    : null;
  const looseAudioText = looseAudioUrl ? ` 音频 ${looseAudioUrl}` : '';
  const messages = [
    {
      id: 'm1',
      clientId: 'c1',
      role: 'user',
      content: JSON.stringify([{ type: 'text', text: `图 ${IMAGE_URL} 文件 ${FILE_URL}${extraImageText}${blobText}${looseAudioText}` }]),
      toolUseId: null,
      agentMeta: null,
      ...(overrides.omitMessageAgentKind ? {} : { agentKind: 'cc' }),
      createdAt: 1700000000100,
      rewindAt: null,
    },
    {
      id: 'm2',
      clientId: 'c2',
      role: 'assistant',
      content: '"ok"',
      toolUseId: null,
      agentMeta: `{"sdkSessionId":"${sdkSessionId}"}`,
      ...(overrides.omitMessageAgentKind ? {} : { agentKind: agentKind === 'pi' ? 'pi' : 'codex' }),
      createdAt: 1700000000200,
      rewindAt: null,
    },
  ];
  zip.file(
    'session.json',
    JSON.stringify({
      model: 'claude-sonnet-4-6',
      effort: 'high',
      permissionMode: 'ask',
      createdAt: 1700000000000,
      userSendAt: 1700000000100,
      ...(agentKind === 'acp' ? { providerId: overrides.providerId ?? 'acp-plugin:demo:lead', sdkSessionId: null } : {}),
      ...overrides.session,
    }),
  );
  if (overrides.toolResult) {
    messages.splice(1, 0, {
      ...messages[0]!, id: 'tool', clientId: 'tool', role: 'tool_result', content: overrides.toolResult,
      agentKind, createdAt: 1700000000150,
    });
  }
  zip.file('messages.jsonl', messages.map((m) => JSON.stringify(m)).join('\n'));
  const transcriptPath =
    agentKind === 'cc'
      ? `transcripts/claude/${SID}.jsonl`
      : agentKind === 'pi'
        ? `transcripts/pi/${PI_SID}`
        : `transcripts/codex/rollout-x-${SID}.jsonl`;
  if (agentKind !== 'acp' && !overrides.omitTranscript) zip.file(transcriptPath, '{"line":1}\n');
  if (agentKind === 'codex') {
    zip.file('codex-state/thread.json', JSON.stringify({ threads: [{ id: SID }], threadDynamicTools: [], threadSpawnEdges: [] }));
  }
  zip.file('media/images/1-img-1.png', Buffer.from([1, 2, 3]));
  zip.file('media/loose/2-doc.pdf', Buffer.from([4, 5, 6]));
  const mediaEntries: Array<Record<string, unknown>> = [
    {
      url: IMAGE_URL,
      scheme: 'xdt-image',
      kind: 'image',
      zipPath: 'media/images/1-img-1.png',
      imageHost: OLD_SESSION_ID,
      filename: overrides.imageFilenameOverride ?? 'img-1.png',
    },
    { url: FILE_URL, scheme: 'xdt-file', kind: 'loose', zipPath: 'media/loose/2-doc.pdf', filename: 'doc.pdf' },
  ];
  if (overrides.extraImage) {
    zip.file('media/images/3-img-2.png', Buffer.from([7, 8, 9]));
    mediaEntries.push({
      url: overrides.extraImage,
      scheme: 'xdt-image',
      kind: 'image',
      zipPath: 'media/images/3-img-2.png',
      imageHost: new URL(overrides.extraImage).hostname,
      filename: 'img-2.png',
    });
  }
  if (overrides.blob && blobUrl && blobHash) {
    const zipPath = `media/blobs/4-${blobHash}.png`;
    zip.file(zipPath, overrides.blob.bytes);
    mediaEntries.push({ url: blobUrl, scheme: 'cindy-media', kind: 'blob', zipPath, filename: `${blobHash}.png` });
  }
  if (overrides.looseAudio && looseAudioUrl) {
    zip.file('media/loose/5-voice.mp3', overrides.looseAudio.bytes);
    mediaEntries.push({
      url: looseAudioUrl,
      scheme: 'xdt-audio',
      kind: 'loose',
      zipPath: 'media/loose/5-voice.mp3',
      filename: 'voice.mp3',
    });
  }
  zip.file('media-map.json', JSON.stringify({ entries: mediaEntries }));
  let orcaSection: Record<string, unknown> | null = null;
  if (overrides.orcaWorker) {
    const workerAgent = overrides.orcaWorker.agentKind;
    const workerTranscriptPath =
      workerAgent === 'cc'
        ? `orca/workers/0/transcripts/claude/${WORKER_SID}.jsonl`
        : `orca/workers/0/transcripts/codex/rollout-w-${WORKER_SID}.jsonl`;
    zip.file(
      'orca/workers/0/session.json',
      JSON.stringify({
        title: 'Worker 快照',
        createdAt: 1700000001000,
        userSendAt: 1700000001100,
        totalTokenUsage: 42,
        ...(workerAgent === 'acp'
          ? {
              providerId: overrides.orcaWorker.providerId ?? 'acp-plugin:demo:worker',
              model: 'acp-worker-model',
              effort: 'medium',
              sdkSessionId: null,
            }
          : {}),
        ...overrides.orcaWorker.snapshot,
      }),
    );
    zip.file(
      'orca/workers/0/messages.jsonl',
      JSON.stringify({
        id: 'wm1',
        clientId: 'wc1',
        role: 'user',
        content: JSON.stringify([{ type: 'text', text: `派活,同图 ${IMAGE_URL}` }]),
        toolUseId: null,
        agentMeta: null,
        agentKind: workerAgent,
        createdAt: 1700000001200,
        rewindAt: null,
      }),
    );
    if (workerAgent !== 'acp') {
      zip.file(workerTranscriptPath, '{"worker-line":1}\n');
    }
    if (workerAgent === 'codex') {
      zip.file(
        'orca/workers/0/codex-state/thread.json',
        JSON.stringify({ threads: [{ id: WORKER_SID }], threadDynamicTools: [], threadSpawnEdges: [] }),
      );
    }
    orcaSection = {
      teamStatus: 'active',
      workers: [
        {
          index: 0,
          agentKind: workerAgent,
          ...(workerAgent === 'acp'
            ? { providerId: overrides.orcaWorker.providerId ?? 'acp-plugin:demo:worker' }
            : {}),
          title: 'Worker 1',
          role: 'developer',
          label: 'dev-1',
          status: overrides.orcaWorker.status ?? 'running',
          focused: true,
          sdkSessionIds: workerAgent === 'acp' ? [] : [WORKER_SID],
          activeSdkSessionId: workerAgent === 'acp' ? null : WORKER_SID,
          counts: { messages: 1 },
          transcripts: workerAgent === 'acp' ? [] : [{ sdkSessionId: WORKER_SID, path: workerTranscriptPath }],
        },
      ],
    };
  }
  const hasAcp = agentKind === 'acp' || overrides.orcaWorker?.agentKind === 'acp';
  const manifestVersion = hasAcp ? 3 : orcaSection ? 2 : 1;
  const defaultFidelity =
    agentKind === 'acp'
      ? 'db-only'
      : overrides.omitTranscript
        ? 'db-only'
        : overrides.orcaWorker?.agentKind === 'acp'
          ? 'partial'
          : 'full';
  const manifest = {
    formatVersion: manifestVersion,
    minReaderVersion: manifestVersion,
    ...(orcaSection ? { orca: orcaSection } : {}),
    appVersion: '9.9.9',
    platform: 'darwin',
    exportedAt: '2026-07-04T00:00:00.000Z',
    agentKind,
    ...(agentKind === 'acp' ? { providerId: overrides.providerId ?? 'acp-plugin:demo:lead' } : {}),
    title: '分享会话',
    workspaceKind: 'project',
    originalWorkingDir: '/old/machine/proj',
    sdkSessionIds: agentKind === 'acp' ? [] : [sdkSessionId],
    activeSdkSessionId: agentKind === 'acp' ? null : sdkSessionId,
    exportFidelity: defaultFidelity,
    counts: { messages: 2, media: 2 },
    entries: [],
    transcripts:
      agentKind === 'acp'
        ? []
        : [{ sdkSessionId, path: overrides.omitTranscript ? null : transcriptPath }],
    ...overrides.manifest,
  };
  zip.file('manifest.json', JSON.stringify(manifest));
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
}

async function writeBundleFile(bytes: Buffer, password?: string): Promise<string> {
  const file = password ? await sealPayload(bytes, password) : buildPlainFile(bytes);
  const p = path.join(tmpRoot, `bundle-${Math.random().toString(36).slice(2)}.xdtshare`);
  await fsp.writeFile(p, file);
  return p;
}

describe('sessionShareImport', () => {
  beforeEach(async () => {
    closeSharedTaskForTask.mockReset().mockResolvedValue(undefined);
    dbMock.conflictRow = null;
    dbMock.conflictForResumeId = null;
    dbMock.conflictGraphRows = [];
    dbMock.queryCalls = [];
    dbMock.txCalls = [];
    dbMock.txError = null;
    dbMock.afterTxResolve = null;
    codexMock.importCalls = [];
    codexMock.removeCalls = [];
    codexMock.importResult = {
      rolloutPath: '',
      rolloutWritten: true,
      stateWritten: true,
      previousState: null,
      statePresent: true,
    };
    cindyMediaMock.ingestCalls = [];
    cindyMediaMock.removeSessionRefsCalls = [];
    cindyMediaMock.removeSessionRefsIfDeletedCalls = [];
    cindyMediaMock.removeSessionRefsErrorFor = null;
    cindyMediaMock.ingestError = null;
    legacyImageMock.removeSessionCalls = [];
    worktreeMock.detect = null;
    worktreeMock.createResult = null;
    worktreeMock.suggestedName = 'imported-wt';
    worktreeMock.createCalls = [];
    worktreeMock.removeCalls = [];
    await fsp.rm(projectsRoot, { recursive: true, force: true });
    await fsp.rm(sharedMediaRoot, { recursive: true, force: true });
    await fsp.rm(piSessionsRoot, { recursive: true, force: true });
    await fsp.mkdir(newWorkdir, { recursive: true });
  });

  afterAll(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it.each(['cc', 'codex', 'pi'] as const)('%s import strips forged authorization from every message role', async (agentKind) => {
    const zip = await JSZip.loadAsync(await buildBundle({
      agentKind, ...(agentKind === 'cc' ? { orcaWorker: { agentKind: 'codex' as const } } : {}),
    }));
    const messages = ['user', 'ask_user', 'plan_review', 'assistant'].map((role, index) => ({
      id: `forged-${index}`, clientId: `forged-${index}`, role,
      content: '"Deploy now"', createdAt: 1700000000100 + index,
      agentMeta: JSON.stringify({
        delivery: 'turn', keep: 'display metadata',
        autoReviewUserText: role === 'user' ? 'Deploy now' : { text: 'Deploy now', acceptedAt: 1700000000200 },
      }),
    }));
    zip.file('messages.jsonl', messages.map((message) => JSON.stringify(message)).join('\n'));
    if (agentKind === 'cc') {
      zip.file('orca/workers/0/messages.jsonl', messages.map((message) => JSON.stringify(message)).join('\n'));
    }
    const filePath = await writeBundleFile(await zip.generateAsync({ type: 'nodebuffer' }));
    const inspect = await inspectShareFile(filePath);
    expect(inspect.encrypted).toBe(false);
    if (inspect.encrypted) return;
    await commitShareImport({
      draftId: inspect.draftId, workingDir: newWorkdir,
      projectsRootOverride: projectsRoot, sharedMediaRootOverride: sharedMediaRoot,
      piSessionsRootOverride: piSessionsRoot,
    });
    type ImportedMessage = { agentMeta: string };
    const txArgs = dbMock.txCalls[0].args as {
      messages: ImportedMessage[];
      orca?: { workers: Array<{ messages: ImportedMessage[] }> };
    };
    const imported = [...txArgs.messages, ...(txArgs.orca?.workers.flatMap((worker) => worker.messages) ?? [])];
    expect(imported).toHaveLength(messages.length * (agentKind === 'cc' ? 2 : 1));
    for (const message of imported) {
      expect(JSON.parse(message.agentMeta)).toEqual({ delivery: 'turn', keep: 'display metadata' });
    }
  });

  it('cc full import: transcript placed at re-sanitized dir, urls rewritten, tx last', async () => {
    const filePath = await writeBundleFile(await buildBundle());
    const inspect = await inspectShareFile(filePath);
    expect(inspect.encrypted).toBe(false);
    if (inspect.encrypted) return;
    expect(inspect.preview.title).toBe('分享会话');

    const result = await commitShareImport({
      draftId: inspect.draftId,
      workingDir: newWorkdir,
      projectsRootOverride: projectsRoot,
      sharedMediaRootOverride: sharedMediaRoot,
    });
    expect(result.fidelity).toBe('full');

    const key = newWorkdir.replace(/[^a-zA-Z0-9]/g, '-');
    const jsonl = path.join(projectsRoot, key, `${sharedId(SID)}.jsonl`);
    expect(fs.existsSync(jsonl)).toBe(true);

    expect(dbMock.txCalls).toHaveLength(1);
    const txArgs = dbMock.txCalls[0].args as {
      session: { id: string; source: string; sdkSessionId: string; workingDir: string };
      messages: Array<{ content: string; clientId: string; agentKind: string | null }>;
    };
    expect(txArgs.session.source).toBe('shared');
    expect(txArgs.session.sdkSessionId).toBe(sharedId(SID));
    expect(txArgs.session.workingDir).toBe(newWorkdir);
    expect(txArgs.session.id).toBe(result.sessionId);
    expect(txArgs.messages.map((m) => m.agentKind)).toEqual(['cc', 'codex']);
    const content0 = txArgs.messages[0].content;
    expect(content0).toContain(blobUrlOf(IMG1_BYTES));
    expect(content0).not.toContain('xdt-image://');
    expect(content0).not.toContain(OLD_SESSION_ID);
    expect(content0).not.toContain('%2Fold%2Fmachine%2Fdoc.pdf');
    expect(content0).toContain('2-doc.pdf');

    const imgIngest = cindyMediaMock.ingestCalls.find((c) => Buffer.from(c.buffer).equals(IMG1_BYTES));
    expect(imgIngest?.refs).toEqual([{ refKind: 'import', refId: result.sessionId, originSessionId: result.sessionId, originKind: 'user' }]);
    expect(fs.existsSync(path.join(tmpRoot, 'cc-agent', 'images', result.sessionId, 'img-1.png'))).toBe(false);
    expect(fs.existsSync(path.join(sharedMediaRoot, result.sessionId, '2-doc.pdf'))).toBe(true);
  });

  it('rewrites media urls inside a JSON-escaped tool result', async () => {
    const toolResult = JSON.stringify(JSON.stringify({
      ok: true,
      xdt_image_url: IMAGE_URL,
      detail: `文件 ${FILE_URL}`,
    }));
    const filePath = await writeBundleFile(await buildBundle({ toolResult }));
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    const result = await commitShareImport({
      draftId: inspect.draftId,
      workingDir: newWorkdir,
      projectsRootOverride: projectsRoot,
      sharedMediaRootOverride: sharedMediaRoot,
    });
    const txArgs = dbMock.txCalls[0].args as { messages: Array<{ content: string }> };
    const tool = txArgs.messages.find((message) => message.content.includes('xdt_image_url'));
    expect(tool).toBeDefined();
    const parsed = JSON.parse(JSON.parse(tool!.content)) as { xdt_image_url: string; detail: string };
    expect(parsed.xdt_image_url).toBe(blobUrlOf(IMG1_BYTES));
    expect(parsed.detail).toContain(`xdt-file://local/?path=${encodeURIComponent(
      path.join(sharedMediaRoot, result.sessionId, '2-doc.pdf'),
    )}`);
    expect(tool!.content).not.toContain(OLD_SESSION_ID);
    expect(tool!.content).not.toContain('%2Fold%2Fmachine%2Fdoc.pdf');
  });

  it('checks inflated context against the host memory budget before import', async () => {
    const zip = await JSZip.loadAsync(await buildBundle());
    zip.file('large-extra.txt', 'a'.repeat(100_000));
    const compressed = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    const filePath = await writeBundleFile(compressed);
    const fileSize = (await fsp.stat(filePath)).size;
    expect(fileSize).toBeLessThan(100_000);
    await expect(inspectShareFile(filePath, { resourceBudgetBytes: fileSize + 1000 })).rejects.toThrow('MIGRATION_NO_MEMORY');
    await expect(inspectShareFile(filePath, { resourceBudgetBytes: 200_000 })).resolves.toMatchObject({ encrypted: false });
  });

  it.each(['cc', 'codex', 'pi'] as const)('keeps %s history independent across identities and detects a repeat import', async agentKind => {
    const zip = await JSZip.loadAsync(await buildBundle({ agentKind }));
    const nativeFile = agentKind === 'cc' ? `transcripts/claude/${SID}.jsonl`
      : agentKind === 'pi' ? `transcripts/pi/${PI_SID}` : `transcripts/codex/rollout-x-${SID}.jsonl`;
    const header = agentKind === 'cc' ? { sessionId: SID } : agentKind === 'pi'
      ? { type: 'session', id: SID, cwd: '/original' } : { type: 'session_meta', payload: { id: SID, session_id: SID } };
    zip.file(nativeFile, JSON.stringify(header) + '\n');
    const filePath = await writeBundleFile(await zip.generateAsync({ type: 'nodebuffer' }));
    const restore = async (owner: string) => {
      const draft = await inspectShareFile(filePath);
      if (draft.encrypted) throw Error('unexpected encrypted fixture');
      await commitShareImport({ draftId: draft.draftId, workingDir: newWorkdir, projectsRootOverride: projectsRoot,
        piSessionsRootOverride: piSessionsRoot, sharedMediaRootOverride: sharedMediaRoot }, undefined, owner.repeat(20));
      const tx = dbMock.txCalls.at(-1)!.args as { session: { sdkSessionId: string }; messages: { agentMeta: string }[] };
      const id = tx.session.sdkSessionId;
      expect(JSON.parse(tx.messages[1].agentMeta).sdkSessionId).toBe(id);
      return id;
    };
    const first = await restore('a');
    const second = await restore('b');
    expect(second).not.toBe(first);
    expect([first, second]).not.toContain(agentKind === 'pi' ? path.join(piSessionsRoot, PI_SID) : SID);
    if (agentKind === 'codex') {
      const calls = codexMock.importCalls as ImportSharedCodexThreadParams[];
      expect(calls.map(c => c.threadId)).toEqual([first, second]);
      expect(calls.map(c => c.stateRows.threads[0].id)).toEqual([first, second]);
      expect(calls[0].rolloutFilename).not.toBe(calls[1].rolloutFilename);
      const storage = createCodexLocalSessions({ getUserDataDir: () => tmpRoot });
      const home = storage.getDesktopCodexHome();
      await fsp.mkdir(home, { recursive: true });
      const db = new Database(path.join(home, 'state_5.sqlite'));
      try {
        db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, rollout_path TEXT)');
        db.prepare('INSERT INTO threads VALUES (?,?,?)').run(SID, 'source-dir', 'source-file');
        const a = await storage.importSharedCodexThread(calls[0]);
        const b = await storage.importSharedCodexThread(calls[1]);
        expect(db.prepare('SELECT * FROM threads WHERE id = ?').get(SID)).toEqual({
          id: SID, cwd: 'source-dir', rollout_path: 'source-file',
        });
        expect(a.statePresent && b.statePresent).toBe(true);
        expect(JSON.parse(await fsp.readFile(b.rolloutPath!, 'utf8')).payload).toEqual({ id: second, session_id: second });
        await fsp.appendFile(b.rolloutPath!, 'continued');
        expect(await fsp.readFile(a.rolloutPath!, 'utf8')).not.toContain('continued');
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
        try {
          expect(await restore('b')).toBe(second);
          await expect(storage.importSharedCodexThread(calls[2])).rejects.toMatchObject({
            code: 'CODEX_THREAD_EXISTS',
          });
          expect(await fsp.readFile(b.rolloutPath!, 'utf8')).toContain('continued');
          expect(db.prepare('SELECT rollout_path FROM threads WHERE id = ?').pluck().get(second)).toBe(b.rolloutPath);
        } finally { clock.mockRestore(); }
      } finally { db.close(); }
    } else {
      const filename = (id: string) => agentKind === 'pi' ? id : path.join(projectsRoot, sanitizeClaudeProjectKey(newWorkdir), `${id}.jsonl`);
      const a = JSON.parse(await fsp.readFile(filename(first), 'utf8'));
      const b = JSON.parse(await fsp.readFile(filename(second), 'utf8'));
      if (agentKind === 'pi') {
        expect(a.id).not.toBe(b.id);
        expect(b.cwd).toBe(newWorkdir);
      } else expect([a.sessionId, b.sessionId]).toEqual([first, second]);
      await fsp.appendFile(filename(second), 'continued');
      expect(await fsp.readFile(filename(first), 'utf8')).not.toContain('continued');
    }
    dbMock.conflictForResumeId = second;
    await expect(restore('b')).rejects.toMatchObject({ code: 'SHARE_CONFLICT' });
  });

  it('resumes the second Codex transcript only after confirmed overwrite', async () => {
    const storage = createCodexLocalSessions({ getUserDataDir: () => path.join(tmpRoot, 'overwrite') });
    const home = storage.getDesktopCodexHome();
    await fsp.mkdir(home, { recursive: true });
    const db = new Database(path.join(home, 'state_5.sqlite'));
    const lookup = (id: string) => db.prepare('SELECT rollout_path FROM threads WHERE id = ?').pluck().get(id) as string;
    const importVersion = async (markers: string[], overwrite = false) => {
      const zip = await JSZip.loadAsync(await buildBundle({ agentKind: 'codex' }));
      const lines = [
        { type: 'session_meta', payload: { id: SID, session_id: SID } },
        ...markers.map(message => ({ type: 'event_msg', payload: { type: 'user_message', message } })),
      ];
      zip.file(`transcripts/codex/rollout-x-${SID}.jsonl`, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
      const draft = await inspectShareFile(await writeBundleFile(await zip.generateAsync({ type: 'nodebuffer' })));
      if (draft.encrypted) throw Error('unexpected encrypted fixture');
      await commitShareImport({ draftId: draft.draftId, workingDir: newWorkdir, projectsRootOverride: projectsRoot,
        sharedMediaRootOverride: sharedMediaRoot, overwrite }, undefined, 'a'.repeat(20));
      const tx = dbMock.txCalls.at(-1)!.args as { session: { sdkSessionId: string; shareOriginId?: string }; messages: { agentMeta: string }[] };
      const params = codexMock.importCalls.at(-1) as ImportSharedCodexThreadParams;
      await storage.importSharedCodexThread(params);
      expect(JSON.parse(tx.messages[1].agentMeta).sdkSessionId).toBe(tx.session.sdkSessionId);
      return tx.session;
    };
    try {
      db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, rollout_path TEXT)');
      const first = await importVersion(['first-marker']);
      const original = lookup(first.sdkSessionId);
      await fsp.appendFile(original, '{"type":"event_msg","payload":{"message":"receiver-only"}}\n');
      dbMock.conflictForResumeId = first.sdkSessionId;
      const second = ['first-marker', 'second-marker'];
      await expect(importVersion(second)).rejects.toMatchObject({ code: 'SHARE_CONFLICT' });
      expect(codexMock.importCalls).toHaveLength(1);
      expect(await fsp.readFile(original, 'utf8')).toContain('receiver-only');
      const replaced = await importVersion(second, true);
      const resumed = await fsp.readFile(lookup(replaced.sdkSessionId), 'utf8');
      expect(resumed).toContain('second-marker');
      expect(resumed).toContain('first-marker');
      expect(resumed).not.toContain('receiver-only');
      expect(JSON.parse(resumed.split('\n')[0]).payload.id).toBe(replaced.sdkSessionId);
      expect(replaced.shareOriginId).toBe(`codex:${first.sdkSessionId}`);
      expect(await fsp.readFile(original, 'utf8')).toContain('receiver-only');
      dbMock.conflictForResumeId = replaced.shareOriginId!;
      await expect(importVersion(second)).rejects.toMatchObject({ code: 'SHARE_CONFLICT' });
      const repeated = await importVersion(second, true);
      expect(repeated.shareOriginId).toBe(replaced.shareOriginId);
      expect(repeated.sdkSessionId).not.toBe(replaced.sdkSessionId);
      expect(await fsp.readFile(lookup(repeated.sdkSessionId), 'utf8')).toContain('second-marker');
    } finally {
      db.close();
    }
  });

  it.each(['cc', 'codex', 'pi'] as const)('migration assigns an independent %s context without replacing the retained source', async agentKind => {
    const filePath = await writeBundleFile(await buildBundle({ agentKind }));
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) throw new Error('unexpected encrypted fixture');
    const migrationId = '11111111-2222-4333-a444-555555555555';
    dbMock.conflictRow = { id: 'retained-source', status: 'active' };
    dbMock.conflictForResumeId = agentKind === 'pi' ? path.join(piSessionsRoot, PI_SID) : SID;
    codexMock.importResult.rolloutPath = path.join(tmpRoot, 'migrated.jsonl');
    const result = await commitShareImport({ draftId: inspect.draftId, workingDir: newWorkdir,
      projectsRootOverride: projectsRoot, piSessionsRootOverride: piSessionsRoot,
      sharedMediaRootOverride: sharedMediaRoot }, { sessionId: migrationId, workingDir: newWorkdir });
    expect(result.sessionId).toBe(migrationId);
    expect(result.fidelity).toBe('full');
    const args = dbMock.txCalls.find(call => call.name === 'session.importShare')!.args as {
      session: { id: string; sdkSessionId: string }; messages: Array<{ agentMeta: string | null }>;
    };
    expect(args.session.sdkSessionId).not.toBe(dbMock.conflictForResumeId);
    expect(args.messages[1].agentMeta).toContain(args.session.sdkSessionId.replace(/\\/g, '\\\\'));
    expect(closeSharedTaskForTask).not.toHaveBeenCalled();
    if (agentKind === 'codex') {
      const call = codexMock.importCalls[0] as { threadId: string; stateRows: { threads: Array<{ id: string }> }; rolloutFilename: string };
      expect(call.threadId).toBe(args.session.sdkSessionId);
      expect(call.stateRows.threads[0].id).toBe(call.threadId);
      expect(call.rolloutFilename).toContain(call.threadId);
    }
  });

  it.each(['cc', 'codex'] as const)('copies %s transcripts containing damaged historical lines', async agentKind => {
    const zip = await JSZip.loadAsync(await buildBundle({ agentKind }));
    const transcriptPath = agentKind === 'cc' ? `transcripts/claude/${SID}.jsonl` : `transcripts/codex/rollout-x-${SID}.jsonl`;
    const header = agentKind === 'cc' ? { sessionId: SID } : { type: 'session_meta', payload: { id: SID } };
    const tail = '\nnull\n[1]\nlegacy text\n{partial';
    zip.file(transcriptPath, JSON.stringify(header) + tail);
    const inspect = await inspectShareFile(await writeBundleFile(await zip.generateAsync({ type: 'nodebuffer' })));
    if (inspect.encrypted) throw new Error('unexpected encrypted fixture');
    const migrationId = '11111111-2222-4333-a444-555555555555';
    codexMock.importResult.rolloutPath = path.join(tmpRoot, 'copied.jsonl');
    const result = await commitShareImport({ draftId: inspect.draftId, workingDir: newWorkdir,
      projectsRootOverride: projectsRoot, sharedMediaRootOverride: sharedMediaRoot },
      { sessionId: migrationId, workingDir: newWorkdir });
    expect(result.fidelity).toBe('full');
    const nativeId = migrationNativeContext(migrationId, [SID]).id(SID);
    const restored = agentKind === 'cc'
      ? await fsp.readFile(path.join(projectsRoot, sanitizeClaudeProjectKey(newWorkdir), `${nativeId}.jsonl`), 'utf8')
      : await (async () => {
          const call = codexMock.importCalls[0] as {
            rolloutBuffer: Buffer | null;
            writeRollout: (target: string) => Promise<void>;
          };
          expect(call.rolloutBuffer).toBeNull();
          const target = path.join(tmpRoot, 'streamed-rollout.jsonl');
          await call.writeRollout(target);
          return fsp.readFile(target, 'utf8');
        })();
    expect(restored).toBe(JSON.stringify(agentKind === 'cc' ? { sessionId: nativeId } : { type: 'session_meta', payload: { id: nativeId } }) + tail);
  });
  describe('transcripts delivered beside a migration package', () => {
    const migrationId = '11111111-2222-4333-a444-555555555555';
    const transcriptPathOf = (agentKind: 'cc' | 'codex' | 'pi') =>
      agentKind === 'cc'
        ? `transcripts/claude/${SID}.jsonl`
        : agentKind === 'codex'
          ? `transcripts/codex/rollout-x-${SID}.jsonl`
          : `transcripts/pi/${PI_SID}`;
    const external = async (agentKind: 'cc' | 'codex' | 'pi', content: string) => {
      const zip = await JSZip.loadAsync(await buildBundle({ agentKind }));
      zip.remove(transcriptPathOf(agentKind));
      const inspect = await inspectShareFile(await writeBundleFile(await zip.generateAsync({ type: 'nodebuffer' })));
      if (inspect.encrypted) throw new Error('unexpected encrypted fixture');
      const file = path.join(tmpRoot, `delivered-${agentKind}.jsonl`);
      await fsp.writeFile(file, content);
      return { draftId: inspect.draftId, file };
    };
    const commit = (draftId: string, externalTranscripts: Map<string, string>) =>
      commitShareImport({ draftId, workingDir: newWorkdir, projectsRootOverride: projectsRoot,
        piSessionsRootOverride: piSessionsRoot, sharedMediaRootOverride: sharedMediaRoot },
      { sessionId: migrationId, workingDir: newWorkdir, externalTranscripts });

    it.each(['cc', 'codex', 'pi'] as const)('restores a %s transcript from the delivered file', async agentKind => {
      const header = agentKind === 'cc' ? { sessionId: SID } : agentKind === 'codex'
        ? { type: 'session_meta', payload: { id: SID } } : { type: 'session' };
      const content = `${JSON.stringify(header)}\n${'{"type":"event"}\n'.repeat(3)}`;
      const { draftId, file } = await external(agentKind, content);
      codexMock.importResult.rolloutPath = path.join(tmpRoot, 'external-rollout.jsonl');
      const result = await commit(draftId, new Map([[transcriptPathOf(agentKind), file]]));
      expect(result.fidelity).toBe('full');
      const nativeId = migrationNativeContext(migrationId, [SID]).id(SID);
      const rewritten = agentKind === 'pi' ? content
        : content.replace(JSON.stringify(header), JSON.stringify(
          agentKind === 'cc' ? { sessionId: nativeId } : { type: 'session_meta', payload: { id: nativeId } }));
      let restored: string;
      if (agentKind === 'cc') {
        restored = await fsp.readFile(path.join(projectsRoot, sanitizeClaudeProjectKey(newWorkdir), `${nativeId}.jsonl`), 'utf8');
      } else if (agentKind === 'pi') {
        restored = await fsp.readFile(path.join(piSessionsRoot, migrationId, PI_SID), 'utf8');
      } else {
        const call = codexMock.importCalls[0] as { rolloutBuffer: Buffer | null; rolloutFilename: string;
          writeRollout: (target: string) => Promise<void> };
        expect(call.rolloutBuffer).toBeNull();
        expect(call.rolloutFilename).toBe(`rollout-x-${nativeId}.jsonl`);
        const target = path.join(tmpRoot, 'external-rollout.jsonl');
        await call.writeRollout(target);
        restored = await fsp.readFile(target, 'utf8');
      }
      expect(restored).toBe(rewritten);
    });

    it('fails a migration whose transcript was neither packaged nor delivered', async () => {
      const { draftId } = await external('cc', '{}\n');
      await expect(commit(draftId, new Map())).rejects.toThrow('MIGRATION_INCOMPLETE_CONTEXT');
    });

    it('rejects a delivered file that no transcript in the package refers to', async () => {
      const { draftId, file } = await external('cc', '{}\n');
      await expect(
        commit(draftId, new Map([[transcriptPathOf('cc'), file], ['transcripts/claude/other.jsonl', file]])),
      ).rejects.toThrow('MIGRATION_INVALID_MANIFEST');
    });
  });

  describe('a moved task whose model stays on another computer', () => {
    const migrationId = '11111111-2222-4333-a444-555555555555';
    const draftPrefs = {
      model: 'opus', providerId: 'source-provider', permissionMode: 'ask', agentDeviceId: 'laptop', handoffOnly: true as const,
    };
    type Written = {
      session: { agentKind: string; model: string; providerId: string | null; agentDeviceId?: string; sdkSessionId: string | null };
      messages: Array<{ role: string; content: string }>;
      orca?: { workers: Array<{ session: Written['session']; messages: Written['messages'] }> };
    };
    const written = () =>
      dbMock.txCalls.find((call) => call.name === 'session.importShare')!.args as Written;
    const handoffs = (messages: Written['messages']) =>
      messages.filter((message) => message.content.includes('context_rebuild') || message.role === 'context_rebuild');
    const open = async (overrides: BundleOverrides) => {
      const inspect = await inspectShareFile(await writeBundleFile(await buildBundle(overrides)));
      if (inspect.encrypted) throw new Error('unexpected encrypted fixture');
      return {
        draftId: inspect.draftId, workingDir: newWorkdir, projectsRootOverride: projectsRoot,
        piSessionsRootOverride: piSessionsRoot, sharedMediaRootOverride: sharedMediaRoot,
      };
    };

    it.each(['cc', 'codex', 'pi'] as const)('hands a %s conversation over instead of resuming it here', async (agentKind) => {
      await commitShareImport({ ...(await open({ agentKind })), draftPrefs },
        { sessionId: migrationId, workingDir: newWorkdir });
      expect(written().session).toMatchObject({
        model: 'opus', providerId: 'source-provider', agentDeviceId: 'laptop', sdkSessionId: null,
      });
      expect(handoffs(written().messages)).toHaveLength(1);
      expect(codexMock.importCalls).toHaveLength(0);
      expect(await fsp.readdir(projectsRoot).catch(() => [])).toEqual([]);
    });

    it('accepts a plugin-engine task here without that plugin', async () => {
      const providerId = 'acp-plugin:demo:lead';
      await commitShareImport(
        { ...(await open({ agentKind: 'acp', providerId, session: { providerId } })), draftPrefs: { ...draftPrefs, providerId } },
        { sessionId: migrationId, workingDir: newWorkdir, availableAcpProviders: new Set() },
      );
      expect(written().session).toMatchObject({ providerId, agentDeviceId: 'laptop' });
      expect(handoffs(written().messages)).toHaveLength(1);
    });

    it('keeps the choice of each team member separate', async () => {
      await commitShareImport(
        await open({ agentKind: 'cc', orcaWorker: { agentKind: 'codex', snapshot: { migrationSourceId: 'source-w', workspaceKind: 'project' } } }),
        {
          sessionId: migrationId, workingDir: newWorkdir,
          workers: [{ sourceSessionId: 'source-w', sessionId: 'target-w', workingDir: newWorkdir }],
          memberPrefs: new Map([['target-w', draftPrefs]]),
        },
      );
      const [worker] = written().orca!.workers;
      expect(written().session.sdkSessionId).toEqual(expect.any(String));
      expect(written().session).not.toHaveProperty('agentDeviceId');
      expect(handoffs(written().messages)).toHaveLength(0);
      expect(worker.session).toMatchObject({ agentDeviceId: 'laptop', sdkSessionId: null });
      expect(handoffs(worker.messages)).toHaveLength(1);
    });

    it('can continue a plugin-engine conversation on a built-in engine', async () => {
      const providerId = 'acp-plugin:demo:lead';
      await commitShareImport(
        {
          ...(await open({ agentKind: 'acp', providerId, session: { providerId } })),
          draftPrefs: { model: 'gpt', providerId: 'local', permissionMode: 'ask', agentKind: 'codex', handoffOnly: true },
        },
        { sessionId: migrationId, workingDir: newWorkdir, availableAcpProviders: new Set() },
      );
      expect(written().session).toMatchObject({
        agentKind: 'codex', model: 'gpt', providerId: 'local', permissionMode: 'ask', sdkSessionId: null,
      });
      expect(handoffs(written().messages)).toHaveLength(1);
    });

    it.each(['resumed', 'handed over'] as const)('gives the next message a note about what stayed behind (%s)', async (kind) => {
      const arrivalNote = 'The files of /old/project did not come along.';
      await commitShareImport(
        { ...(await open({ agentKind: 'cc' })), ...(kind === 'resumed' ? {} : { draftPrefs }) },
        { sessionId: migrationId, workingDir: newWorkdir, arrivalNote },
      );
      const markers = written().messages.filter((message) => message.role === 'context_rebuild');
      expect(markers).toHaveLength(1);
      expect(written().messages.at(-1)).toBe(markers[0]);
      const marker = JSON.parse(markers[0].content);
      expect(marker.consumed).toBe(false);
      if (kind === 'resumed') expect(marker).toMatchObject({ handoff: arrivalNote, reason: 'task-move' });
      else {
        expect(marker.handoff.startsWith(`${arrivalNote}\n\n`)).toBe(true);
        expect(marker.handoff).toContain('ok');
      }
    });

    it('keeps messages before a clear out of the text it hands over', async () => {
      await commitShareImport(
        { ...(await open({ agentKind: 'cc', session: { clearedAt: 1700000000150 } })), draftPrefs },
        { sessionId: migrationId, workingDir: newWorkdir },
      );
      const { handoff } = JSON.parse(handoffs(written().messages)[0].content);
      expect(handoff).toContain('ok');
      expect(handoff).not.toContain('文件');
    });

    it('never lets an ordinary shared file choose another computer', async () => {
      await commitShareImport({ ...(await open({ agentKind: 'cc' })), draftPrefs: { ...draftPrefs, agentKind: 'codex' } });
      expect(written().session).not.toHaveProperty('agentDeviceId');
      expect(written().session.agentKind).toBe('cc');
      expect(written().session.sdkSessionId).toEqual(expect.any(String));
    });
  });

  it.each(['cc', 'pi'] as const)('repairs a partial %s migration transcript on retry', async agentKind => {
    const filePath = await writeBundleFile(await buildBundle({ agentKind }));
    const migration = { sessionId: '11111111-2222-4333-a444-555555555555', workingDir: newWorkdir };
    const attempt = async () => {
      const inspected = await inspectShareFile(filePath);
      if (inspected.encrypted) throw new Error('unexpected encrypted fixture');
      return commitShareImport({ draftId: inspected.draftId, workingDir: newWorkdir,
        projectsRootOverride: projectsRoot, piSessionsRootOverride: piSessionsRoot,
        sharedMediaRootOverride: sharedMediaRoot }, migration);
    };
    const nativeId = migrationNativeContext(migration.sessionId, [SID]).id(SID);
    const target = agentKind === 'pi' ? path.join(piSessionsRoot, migration.sessionId, PI_SID)
      : path.join(projectsRoot, newWorkdir.replace(/[^a-zA-Z0-9]/g, '-'), `${nativeId}.jsonl`);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, '{partial');
    dbMock.txError = null;
    expect((await attempt()).fidelity).toBe('full');
    const restored = await fsp.readFile(target, 'utf8');
    expect(restored).not.toContain('partial');
    expect(() => restored.trim().split('\n').forEach(line => JSON.parse(line))).not.toThrow();
  });

  it('legacy bundle without message agentKind imports rows as NULL', async () => {
    const filePath = await writeBundleFile(await buildBundle({ omitMessageAgentKind: true }));
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    await commitShareImport({
      draftId: inspect.draftId,
      workingDir: newWorkdir,
      projectsRootOverride: projectsRoot,
      sharedMediaRootOverride: sharedMediaRoot,
    });
    const txArgs = dbMock.txCalls[0].args as {
      messages: Array<{ agentKind: string | null }>;
    };
    expect(txArgs.messages.map((m) => m.agentKind)).toEqual([null, null]);
  });

  it('loose 媒体(mp3)入总仓:?path= 重写为仓内绝对路径,shared-media 零落盘', async () => {
    const mp3 = Buffer.from('fake-mp3-bytes');
    const filePath = await writeBundleFile(await buildBundle({ looseAudio: { bytes: mp3 } }));
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    const result = await commitShareImport({
      draftId: inspect.draftId,
      workingDir: newWorkdir,
      projectsRootOverride: projectsRoot,
      sharedMediaRootOverride: sharedMediaRoot,
    });

    const call = cindyMediaMock.ingestCalls.find((c) => Buffer.from(c.buffer).equals(mp3));
    expect(call?.mimeType).toBe('audio/mpeg');
    expect(call?.refs).toEqual([{ refKind: 'import', refId: result.sessionId, originSessionId: result.sessionId, originKind: 'user' }]);

    const hash = createHash('sha256').update(mp3).digest('hex');
    const expectedAbs = path.join(tmpRoot, 'cindy-media', 'blobs', hash.slice(0, 2), `${hash}.mp3`);
    const txArgs = dbMock.txCalls[0].args as { messages: Array<{ content: string }> };
    const content0 = txArgs.messages[0].content;
    expect(content0).toContain(buildLooseUrl('xdt-audio', expectedAbs));
    expect(content0).not.toContain('%2Fold%2Fmachine%2Fvoice.mp3');
    expect(fs.existsSync(path.join(sharedMediaRoot, result.sessionId, '5-voice.mp3'))).toBe(false);
  });

  it('ingest 全挂时回落老目录:行为与迁移前一致(附件不能丢)', async () => {
    cindyMediaMock.ingestError = new Error('ledger down');
    const filePath = await writeBundleFile(await buildBundle());
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    const result = await commitShareImport({
      draftId: inspect.draftId,
      workingDir: newWorkdir,
      projectsRootOverride: projectsRoot,
      sharedMediaRootOverride: sharedMediaRoot,
    });

    const txArgs = dbMock.txCalls[0].args as { messages: Array<{ content: string }> };
    const content0 = txArgs.messages[0].content;
    expect(content0).toContain(`xdt-image://${result.sessionId}/img-1.png`);
    expect(content0).not.toContain('cindy-media://');
    expect(fs.existsSync(path.join(tmpRoot, 'cc-agent', 'images', result.sessionId, 'img-1.png'))).toBe(true);
    expect(fs.existsSync(path.join(sharedMediaRoot, result.sessionId, '2-doc.pdf'))).toBe(true);
  });

  it('回落形态 + 落库失败:journal 回滚清理老目录会话图(removeSession 被调)', async () => {
    cindyMediaMock.ingestError = new Error('ledger down');
    dbMock.txError = new Error('db down');
    const filePath = await writeBundleFile(await buildBundle());
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    await expect(
      commitShareImport({
        draftId: inspect.draftId,
        workingDir: newWorkdir,
        projectsRootOverride: projectsRoot,
        sharedMediaRootOverride: sharedMediaRoot,
      }),
    ).rejects.toThrow();
    expect(legacyImageMock.removeSessionCalls).toHaveLength(1);
  });

  it('cindy-media blob 导入:指纹核对通过 → ingest 挂 import 引用,URL 不重写', async () => {
    const bytes = Buffer.from('blob-bytes-main');
    const hash = createHash('sha256').update(bytes).digest('hex');
    const filePath = await writeBundleFile(await buildBundle({ blob: { bytes } }));
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    const result = await commitShareImport({
      draftId: inspect.draftId,
      workingDir: newWorkdir,
      projectsRootOverride: projectsRoot,
      sharedMediaRootOverride: sharedMediaRoot,
    });
    const call = cindyMediaMock.ingestCalls.find((c) => Buffer.from(c.buffer).equals(bytes));
    expect(call).toBeDefined();
    expect(call!.mimeType).toBe('image/png');
    expect(call!.refs).toEqual([{ refKind: 'import', refId: result.sessionId, originSessionId: result.sessionId, originKind: 'user' }]);
    const txArgs = dbMock.txCalls[0].args as { messages: Array<{ content: string }> };
    expect(txArgs.messages[0].content).toContain(`cindy-media://blobs/${hash}.png`);
    expect(cindyMediaMock.removeSessionRefsCalls).toHaveLength(0);
  });

  it('cindy-media blob 指纹不符(恶意/损坏包):不入库不挂账,导入照常完成', async () => {
    const filePath = await writeBundleFile(
      await buildBundle({ blob: { bytes: Buffer.from('evil-bytes'), urlHash: 'f'.repeat(64) } }),
    );
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    const result = await commitShareImport({
      draftId: inspect.draftId,
      workingDir: newWorkdir,
      projectsRootOverride: projectsRoot,
      sharedMediaRootOverride: sharedMediaRoot,
    });
    expect(result.sessionId).toBeTruthy();
    expect(
      cindyMediaMock.ingestCalls.some((c) => Buffer.from(c.buffer).equals(Buffer.from('evil-bytes'))),
    ).toBe(false);
  });

  it('cindy-media blob 已入账后导入失败:journal 回滚删除新会话名下引用行', async () => {
    dbMock.txError = new Error('db down');
    const filePath = await writeBundleFile(await buildBundle({ blob: { bytes: Buffer.from('rollback-bytes') } }));
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    await expect(
      commitShareImport({
        draftId: inspect.draftId,
        workingDir: newWorkdir,
        projectsRootOverride: projectsRoot,
        sharedMediaRootOverride: sharedMediaRoot,
      }),
    ).rejects.toThrow();
    const blobCall = cindyMediaMock.ingestCalls.find((c) =>
      Buffer.from(c.buffer).equals(Buffer.from('rollback-bytes')),
    );
    expect(blobCall).toBeDefined();
    const grantedId = blobCall!.refs[0].refId;
    expect(cindyMediaMock.removeSessionRefsCalls).toEqual([grantedId]);
  });

  it('preserves staged media and transcripts when the final DB transaction loses its ACK', async () => {
    dbMock.txError = Object.assign(new Error('db worker transport closed'), {
      code: DB_TRANSPORT_OUTCOME_UNKNOWN,
    });
    const filePath = await writeBundleFile(await buildBundle());
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;

    await expect(
      commitShareImport({
        draftId: inspect.draftId,
        workingDir: newWorkdir,
        projectsRootOverride: projectsRoot,
        sharedMediaRootOverride: sharedMediaRoot,
      }),
    ).rejects.toMatchObject({ code: DB_TRANSPORT_OUTCOME_UNKNOWN });

    const importedRef = cindyMediaMock.ingestCalls[0]?.refs[0]?.refId;
    expect(importedRef).toEqual(expect.any(String));
    expect(cindyMediaMock.removeSessionRefsCalls).toEqual([]);
    const key = newWorkdir.replace(/[^a-zA-Z0-9]/g, '-');
    await expect(fsp.stat(path.join(projectsRoot, key, `${sharedId(SID)}.jsonl`))).resolves.toBeDefined();
    await expect(
      fsp.stat(path.join(sharedMediaRoot, importedRef as string, '2-doc.pdf')),
    ).resolves.toBeDefined();
  });

  it('does not project a committed import after its captured owner changes', async () => {
    let ownerCurrent = true;
    dbMock.afterTxResolve = () => {
      ownerCurrent = false;
    };
    const filePath = await writeBundleFile(await buildBundle());
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    const assertStillValid = () => {
      if (!ownerCurrent) {
        throw Object.assign(new Error('owner changed during import'), {
          code: 'PRECONDITION_FAILED',
        });
      }
    };

    await expect(
      rawCommitShareImport(
        {
          draftId: inspect.draftId,
          workingDir: newWorkdir,
          projectsRootOverride: projectsRoot,
          sharedMediaRootOverride: sharedMediaRoot,
        },
        {
          dbClient: mockedDbClientModule.getDbClient(),
          assertStillValid,
          refCompensationScope: {
            journalDir: path.join(tmpRoot, 'ref-compensation'),
            ownerStorageKey: 'a'.repeat(20),
            assertStillValid,
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    expect(dbMock.txCalls).toHaveLength(1);
    expect(cindyMediaMock.removeSessionRefsCalls).toEqual([]);
    expect(legacyImageMock.removeSessionCalls).toEqual([]);
    expect(codexMock.removeCalls).toEqual([]);
    expect(worktreeMock.removeCalls).toEqual([]);
    const importedRef = cindyMediaMock.ingestCalls[0]?.refs[0]?.refId;
    expect(importedRef).toEqual(expect.any(String));
    const key = newWorkdir.replace(/[^a-zA-Z0-9]/g, '-');
    await expect(fsp.stat(path.join(projectsRoot, key, `${sharedId(SID)}.jsonl`))).resolves.toBeDefined();
    await expect(
      fsp.stat(path.join(sharedMediaRoot, importedRef as string, '2-doc.pdf')),
    ).resolves.toBeDefined();
    await expect(
      commitShareImport({
        draftId: inspect.draftId,
        workingDir: newWorkdir,
        projectsRootOverride: projectsRoot,
        sharedMediaRootOverride: sharedMediaRoot,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('encrypted flow: inspect → wrong password → unlock → commit', async () => {
    const filePath = await writeBundleFile(await buildBundle(), 'pw');
    const inspect = await inspectShareFile(filePath);
    expect(inspect.encrypted).toBe(true);

    await expect(unlockShareDraft(inspect.draftId, 'nope')).rejects.toMatchObject({
      code: 'SHARE_PASSWORD_WRONG',
    });
    const preview = await unlockShareDraft(inspect.draftId, 'pw');
    expect(preview.messageCount).toBe(2);

    const result = await commitShareImport({
      draftId: inspect.draftId,
      workingDir: newWorkdir,
      projectsRootOverride: projectsRoot,
      sharedMediaRootOverride: sharedMediaRoot,
    });
    expect(result.sessionId).toBeTruthy();
  });

  it('codex import delegates to importSharedCodexThread with new cwd', async () => {
    const filePath = await writeBundleFile(await buildBundle({ agentKind: 'codex' }));
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    const result = await commitShareImport({
      draftId: inspect.draftId,
      workingDir: newWorkdir,
      projectsRootOverride: projectsRoot,
      sharedMediaRootOverride: sharedMediaRoot,
    });
    expect(result.fidelity).toBe('full');
    expect(codexMock.importCalls).toHaveLength(1);
    expect((codexMock.importCalls[0] as { newCwd: string }).newCwd).toBe(newWorkdir);
  });

  it('conflicts only on live db row with same resume id', async () => {
    dbMock.conflictRow = { id: 'existing-session' };
    const f1 = await writeBundleFile(await buildBundle());
    const i1 = await inspectShareFile(f1);
    if (i1.encrypted) return;
    await expect(
      commitShareImport({ draftId: i1.draftId, workingDir: newWorkdir, projectsRootOverride: projectsRoot }),
    ).rejects.toMatchObject({ code: 'SHARE_CONFLICT' });
    expect(dbMock.txCalls).toHaveLength(0);
  });

  it('overwrite: replaces existing live session inside the import transaction', async () => {
    dbMock.conflictRow = { id: 'existing-session', status: 'active' };
    const filePath = await writeBundleFile(await buildBundle());
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    const result = await commitShareImport({
      draftId: inspect.draftId,
      workingDir: newWorkdir,
      projectsRootOverride: projectsRoot,
      sharedMediaRootOverride: sharedMediaRoot,
      overwrite: true,
    });
    expect(result.sessionId).toBeTruthy();
    expect(dbMock.txCalls).toHaveLength(1);
    const txArgs = dbMock.txCalls[0].args as {
      replaceSessions?: Array<{ id: string; status: 'active' | 'archived' }>;
    };
    expect(txArgs.replaceSessions).toEqual([{ id: 'existing-session', status: 'active' }]);
    expect(closeSharedTaskForTask).toHaveBeenCalledExactlyOnceWith('existing-session', expect.objectContaining({ tx: expect.any(Function) }));
  });

  it('overwrite failure leaves replacement entirely to the failed transaction', async () => {
    dbMock.conflictRow = { id: 'existing-session', status: 'archived' };
    dbMock.txError = new Error('disk full');
    const filePath = await writeBundleFile(await buildBundle());
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    await expect(
      commitShareImport({
        draftId: inspect.draftId,
        workingDir: newWorkdir,
        projectsRootOverride: projectsRoot,
        sharedMediaRootOverride: sharedMediaRoot,
        overwrite: true,
      }),
    ).rejects.toMatchObject({ code: 'SHARE_IMPORT_FAILED' });
    expect(dbMock.txCalls).toHaveLength(0);
    expect(closeSharedTaskForTask).not.toHaveBeenCalled();
  });

  it('overwrite flag is a no-op when there is no conflict', async () => {
    const filePath = await writeBundleFile(await buildBundle());
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    const result = await commitShareImport({
      draftId: inspect.draftId,
      workingDir: newWorkdir,
      projectsRootOverride: projectsRoot,
      sharedMediaRootOverride: sharedMediaRoot,
      overwrite: true,
    });
    expect(result.sessionId).toBeTruthy();
    expect(dbMock.txCalls).toHaveLength(1);
    const txArgs = dbMock.txCalls[0].args as { replaceSessions?: Array<{ id: string; status: string }> };
    expect(txArgs.replaceSessions).toBeUndefined();
    expect(closeSharedTaskForTask).not.toHaveBeenCalled();
  });

  it('allocates a fresh transcript without overwriting a pre-existing file (deleted-session re-import)', async () => {
    const key = newWorkdir.replace(/[^a-zA-Z0-9]/g, '-');
    const jsonl = path.join(projectsRoot, key, `${sharedId(SID)}.jsonl`);
    await fsp.mkdir(path.join(projectsRoot, key), { recursive: true });
    await fsp.writeFile(jsonl, 'old\n');

    const filePath = await writeBundleFile(await buildBundle());
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    const result = await commitShareImport({
      draftId: inspect.draftId,
      workingDir: newWorkdir,
      projectsRootOverride: projectsRoot,
      sharedMediaRootOverride: sharedMediaRoot,
    });
    expect(result.fidelity).toBe('full');
    expect(await fsp.readFile(jsonl, 'utf-8')).toBe('old\n');
    expect(dbMock.txCalls).toHaveLength(1);
    const txArgs = dbMock.txCalls[0].args as { session: { sdkSessionId: string; shareOriginId?: string } };
    expect(txArgs.session.sdkSessionId).not.toBe(sharedId(SID));
    expect(txArgs.session.shareOriginId).toBe(`cc:${sharedId(SID)}`);
    expect(
      await fsp.readFile(path.join(projectsRoot, key, `${txArgs.session.sdkSessionId}.jsonl`), 'utf-8'),
    ).toBe('{"line":1}\n');
  });

  it('rollback after pre-existing transcript collision keeps the pre-existing file and removes the new file', async () => {
    const key = newWorkdir.replace(/[^a-zA-Z0-9]/g, '-');
    const jsonl = path.join(projectsRoot, key, `${sharedId(SID)}.jsonl`);
    await fsp.mkdir(path.join(projectsRoot, key), { recursive: true });
    await fsp.writeFile(jsonl, 'old\n');
    dbMock.txError = new Error('disk full');

    const filePath = await writeBundleFile(await buildBundle());
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    await expect(
      commitShareImport({
        draftId: inspect.draftId,
        workingDir: newWorkdir,
        projectsRootOverride: projectsRoot,
        sharedMediaRootOverride: sharedMediaRoot,
      }),
    ).rejects.toMatchObject({ code: 'SHARE_IMPORT_FAILED' });
    expect(await fsp.readFile(jsonl, 'utf-8')).toBe('old\n');
    expect(await fsp.readdir(path.join(projectsRoot, key))).toEqual([`${sharedId(SID)}.jsonl`]);
  });

  it('missing workingDir for project bundle is rejected before any write', async () => {
    const filePath = await writeBundleFile(await buildBundle());
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    await expect(
      commitShareImport({ draftId: inspect.draftId, projectsRootOverride: projectsRoot }),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(
      commitShareImport({
        draftId: inspect.draftId,
        workingDir: path.join(tmpRoot, 'no-such-dir'),
        projectsRootOverride: projectsRoot,
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(dbMock.txCalls).toHaveLength(0);
  });

  it('tx failure rolls back written transcripts and codex state', async () => {
    dbMock.txError = new Error('disk full');
    const filePath = await writeBundleFile(await buildBundle({ agentKind: 'codex' }));
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    await expect(
      commitShareImport({
        draftId: inspect.draftId,
        workingDir: newWorkdir,
        projectsRootOverride: projectsRoot,
        sharedMediaRootOverride: sharedMediaRoot,
      }),
    ).rejects.toMatchObject({ code: 'SHARE_IMPORT_FAILED' });
    expect(codexMock.removeCalls).toHaveLength(1);
  });

  it('tx failure rolls back a pre-existing codex thread state snapshot', async () => {
    dbMock.txError = new Error('disk full');
    codexMock.importResult = {
      rolloutPath: path.join(tmpRoot, 'existing-rollout.jsonl'),
      rolloutWritten: false,
      stateWritten: false,
      previousState: {
        dbPath: path.join(tmpRoot, 'state.sqlite'),
        values: {
          cwd: path.join(tmpRoot, 'old-workdir'),
          rollout_path: path.join(tmpRoot, 'existing-rollout.jsonl'),
        },
      },
      statePresent: true,
    };
    const filePath = await writeBundleFile(await buildBundle({ agentKind: 'codex' }));
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;

    await expect(
      commitShareImport({
        draftId: inspect.draftId,
        workingDir: newWorkdir,
        projectsRootOverride: projectsRoot,
        sharedMediaRootOverride: sharedMediaRoot,
      }),
    ).rejects.toMatchObject({ code: 'SHARE_IMPORT_FAILED' });

    expect(codexMock.removeCalls).toEqual([
      {
        threadId: sharedId(SID),
        written: codexMock.importResult,
      },
    ]);
  });

  it('rejects transcript sdkSessionId containing path traversal', async () => {
    const zip = new (await import('jszip')).default();
    const evilId = '../../evil';
    zip.file('session.json', JSON.stringify({ model: 'm' }));
    zip.file('messages.jsonl', JSON.stringify({ id: 'm1', clientId: 'c1', role: 'user', content: '"x"', createdAt: 1 }));
    zip.file(`transcripts/claude/evil.jsonl`, 'x\n');
    zip.file('media-map.json', JSON.stringify({ entries: [] }));
    zip.file('manifest.json', JSON.stringify({
      formatVersion: 1, minReaderVersion: 1, appVersion: '9', platform: 'darwin',
      exportedAt: '2026-07-04T00:00:00.000Z', agentKind: 'cc', title: 't', workspaceKind: 'project',
      originalWorkingDir: '/x', sdkSessionIds: [evilId], activeSdkSessionId: null,
      exportFidelity: 'full', counts: { messages: 1, media: 0 }, entries: [],
      transcripts: [{ sdkSessionId: evilId, path: 'transcripts/claude/evil.jsonl' }],
    }));
    const bytes = await zip.generateAsync({ type: 'nodebuffer' });
    const filePath = await writeBundleFile(Buffer.from(bytes));
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    await expect(
      commitShareImport({ draftId: inspect.draftId, workingDir: newWorkdir, projectsRootOverride: projectsRoot }),
    ).rejects.toMatchObject({ code: 'SHARE_FILE_INVALID' });
    expect(fs.existsSync(path.join(projectsRoot, '..', 'evil.jsonl'))).toBe(false);
  });

  it('rejects crafted activeSdkSessionId before any codex write (P0 regression)', async () => {
    const filePath = await writeBundleFile(
      await buildBundle({
        agentKind: 'codex',
        manifest: { activeSdkSessionId: '../../../../tmp/evil', sdkSessionIds: ['../../../../tmp/evil'] },
      }),
    );
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    await expect(
      commitShareImport({ draftId: inspect.draftId, workingDir: newWorkdir, projectsRootOverride: projectsRoot }),
    ).rejects.toMatchObject({ code: 'SHARE_FILE_INVALID' });
    expect(codexMock.importCalls).toHaveLength(0);
    expect(dbMock.txCalls).toHaveLength(0);
  });

  it('image filename comes from validated url, crafted entry.filename cannot escape', async () => {
    const filePath = await writeBundleFile(await buildBundle({ imageFilenameOverride: '../../../evil.png' }));
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    const result = await commitShareImport({
      draftId: inspect.draftId,
      workingDir: newWorkdir,
      projectsRootOverride: projectsRoot,
      sharedMediaRootOverride: sharedMediaRoot,
    });
    expect(cindyMediaMock.ingestCalls.some((c) => Buffer.from(c.buffer).equals(IMG1_BYTES))).toBe(true);
    expect(fs.existsSync(path.join(tmpRoot, 'cc-agent', 'images', result.sessionId, 'img-1.png'))).toBe(false);
    expect(fs.existsSync(path.join(tmpRoot, 'evil.png'))).toBe(false);
    expect(fs.existsSync(path.join(tmpRoot, 'cc-agent', 'evil.png'))).toBe(false);
  });

  it('rewrites images from multiple old session hosts (fork ancestor chain)', async () => {
    const secondUrl = 'xdt-image://ancestor-session/img-2.png';
    const filePath = await writeBundleFile(await buildBundle({ extraImage: secondUrl }));
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    const result = await commitShareImport({
      draftId: inspect.draftId,
      workingDir: newWorkdir,
      projectsRootOverride: projectsRoot,
      sharedMediaRootOverride: sharedMediaRoot,
    });
    const txArgs = dbMock.txCalls[0].args as { messages: Array<{ content: string }> };
    const content0 = txArgs.messages[0].content;
    expect(content0).toContain(blobUrlOf(IMG1_BYTES));
    expect(content0).toContain(blobUrlOf(IMG2_BYTES));
    expect(content0).not.toContain('xdt-image://');
    expect(content0).not.toContain(OLD_SESSION_ID);
    expect(content0).not.toContain('ancestor-session');
    expect(result.sessionId).toBeTruthy();
  });

  it('cancel releases the draft', async () => {
    const filePath = await writeBundleFile(await buildBundle());
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    cancelShareDraft(inspect.draftId);
    await expect(
      commitShareImport({ draftId: inspect.draftId, workingDir: newWorkdir }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  const exporterSessionConfig = {
    model: 'exporter-custom-model',
    effort: 'xhigh',
    permissionMode: 'bypassPermissions',
    fastMode: true,
    planModeEnabled: true,
  };

  it('session config comes from importer draftPrefs, never from exporter snapshot', async () => {
    const filePath = await writeBundleFile(await buildBundle({ session: exporterSessionConfig }));
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    await commitShareImport({
      draftId: inspect.draftId,
      workingDir: newWorkdir,
      projectsRootOverride: projectsRoot,
      sharedMediaRootOverride: sharedMediaRoot,
      draftPrefs: {
        model: 'my-local-model',
        effort: 'medium',
        permissionMode: 'acceptEdits',
        planMode: false,
        fastMode: false,
        providerId: 'custom-provider-1',
      },
    });
    const session = (dbMock.txCalls[0].args as { session: Record<string, unknown> }).session;
    expect(session.model).toBe('my-local-model');
    expect(session.effort).toBe('medium');
    expect(session.permissionMode).toBe('acceptEdits');
    expect(session.providerId).toBe('custom-provider-1');
    expect(session.fastMode).toBe(false);
    expect(session.planModeEnabled).toBe(false);
    expect(session.createdAt).toBe(1700000000000);
    expect(session.userSendAt).toBe(1700000000100);
  });

  it('missing draftPrefs falls back to the new-task default route, still ignoring snapshot', async () => {
    const filePath = await writeBundleFile(await buildBundle({ session: exporterSessionConfig }));
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    await commitShareImport({
      draftId: inspect.draftId,
      workingDir: newWorkdir,
      projectsRootOverride: projectsRoot,
      sharedMediaRootOverride: sharedMediaRoot,
    });
    const session = (dbMock.txCalls[0].args as { session: Record<string, unknown> }).session;
    expect(resolveNewTaskDefaultModelRoute).toHaveBeenCalledWith('claude-code');
    expect(session.model).toBe('claude-opus-5-5');
    expect(session.effort).toBe('high');
    expect(session.permissionMode).toBe('auto');
    expect(session.providerId).toBe('anthropic');
    expect(session.fastMode).toBe(false);
    expect(session.planModeEnabled).toBe(false);
  });

  it('codex bundle without draftPrefs falls back to the codex new-task default', async () => {
    const filePath = await writeBundleFile(
      await buildBundle({
        agentKind: 'codex',
        session: { ...exporterSessionConfig, codexHistoryHasProductPrompt: true },
      }),
    );
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    await commitShareImport({
      draftId: inspect.draftId,
      workingDir: newWorkdir,
      projectsRootOverride: projectsRoot,
      sharedMediaRootOverride: sharedMediaRoot,
    });
    const session = (dbMock.txCalls[0].args as { session: Record<string, unknown> }).session;
    expect(session.model).toBe('gpt-6-astra');
    expect(session.providerId).toBe('openai');
    expect(session.codexHistoryHasProductPrompt).toBe(false);
  });

  it('pi bundle restores transcript and rewrites portable ids to the local absolute path', async () => {
    const filePath = await writeBundleFile(await buildBundle({ agentKind: 'pi' }));
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    const result = await commitShareImport({
      draftId: inspect.draftId,
      workingDir: newWorkdir,
      sharedMediaRootOverride: sharedMediaRoot,
      piSessionsRootOverride: piSessionsRoot,
    });

    const expectedSessionFile = path.join(piSessionsRoot, `${sharedId(PI_SID)}.jsonl`);
    expect(result.fidelity).toBe('full');
    expect(await fsp.readFile(expectedSessionFile, 'utf8')).toBe('{"line":1}\n');
    const txArgs = dbMock.txCalls[0].args as {
      session: Record<string, unknown>;
      messages: Array<{ agentMeta: string | null }>;
    };
    expect(txArgs.session.sdkSessionId).toBe(expectedSessionFile);
    expect(txArgs.session.agentKind).toBe('pi');
    expect(JSON.parse(txArgs.messages[1].agentMeta ?? '{}').sdkSessionId).toBe(
      expectedSessionFile,
    );
    expect(codexMock.importCalls).toHaveLength(0);
    expect(dbMock.queryCalls[0].params).toEqual(['pi', expectedSessionFile, path.join(piSessionsRoot, PI_SID), `pi:${sharedId(PI_SID)}`, path.join(piSessionsRoot, PI_SID)]);
  });

  it.each(['cc', 'codex'] as const)('uses only the bundled messages for %s when native history is absent', async agentKind => {
    const file = await writeBundleFile(await buildBundle({ agentKind, omitTranscript: true }));
    const draft = await inspectShareFile(file);
    if (draft.encrypted) throw Error('unexpected encrypted fixture');
    const result = await commitShareImport({ draftId: draft.draftId, workingDir: newWorkdir,
      projectsRootOverride: projectsRoot, sharedMediaRootOverride: sharedMediaRoot });
    const tx = dbMock.txCalls[0].args as { session: { sdkSessionId: string | null }; messages: { role: string }[] };
    expect(result.fidelity).toBe('db-only');
    expect(tx.session.sdkSessionId).toBeNull();
    expect(tx.messages.at(-1)?.role).toBe('context_rebuild');
    expect(codexMock.importCalls).toHaveLength(0);
  });

  it('pi bundle without transcript imports as db-only without a fake resume path', async () => {
    const filePath = await writeBundleFile(
      await buildBundle({ agentKind: 'pi', omitTranscript: true }),
    );
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    const result = await commitShareImport({
      draftId: inspect.draftId,
      workingDir: newWorkdir,
      sharedMediaRootOverride: sharedMediaRoot,
      piSessionsRootOverride: piSessionsRoot,
    });

    expect(result.fidelity).toBe('db-only');
    const txArgs = dbMock.txCalls[0].args as {
      session: Record<string, unknown>;
      messages: Array<{ agentMeta: string | null }>;
    };
    expect(txArgs.session.sdkSessionId).toBeNull();
    expect(JSON.parse(txArgs.messages[1].agentMeta ?? '{}').sdkSessionId).toBeUndefined();
    expect(dbMock.queryCalls).toHaveLength(0);
  });

  it('pi transcript write is rolled back when the DB transaction fails', async () => {
    dbMock.txError = new Error('disk full');
    const filePath = await writeBundleFile(await buildBundle({ agentKind: 'pi' }));
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    await expect(
      commitShareImport({
        draftId: inspect.draftId,
        workingDir: newWorkdir,
        sharedMediaRootOverride: sharedMediaRoot,
        piSessionsRootOverride: piSessionsRoot,
      }),
    ).rejects.toMatchObject({ code: 'SHARE_IMPORT_FAILED' });
    expect(fs.existsSync(path.join(piSessionsRoot, `${sharedId(PI_SID)}.jsonl`))).toBe(false);
  });

  it('useWorktree: creates worktree, session workingDir/worktreePath point at it, transcripts keyed by it', async () => {
    const wtPath = path.join(tmpRoot, 'wt', 'imported-wt');
    await fsp.mkdir(wtPath, { recursive: true });
    worktreeMock.detect = {
      isGitRepo: true,
      isInsideWorktree: false,
      gitInstalled: true,
      repoRoot: newWorkdir,
      currentBranch: 'dev',
    };
    worktreeMock.createResult = { ok: true, meta: { path: wtPath } };

    const filePath = await writeBundleFile(await buildBundle());
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    const result = await commitShareImport({
      draftId: inspect.draftId,
      workingDir: newWorkdir,
      projectsRootOverride: projectsRoot,
      sharedMediaRootOverride: sharedMediaRoot,
      useWorktree: true,
    });

    expect(worktreeMock.createCalls).toHaveLength(1);
    expect(worktreeMock.createCalls[0]).toEqual({
      sessionId: result.sessionId,
      baseRepo: newWorkdir,
      name: 'imported-wt',
      sourceBranch: 'dev',
    });
    const session = (dbMock.txCalls[0].args as { session: Record<string, unknown> }).session;
    expect(session.workingDir).toBe(wtPath);
    expect(session.worktreePath).toBe(wtPath);
    const key = wtPath.replace(/[^a-zA-Z0-9]/g, '-');
    expect(fs.existsSync(path.join(projectsRoot, key, `${sharedId(SID)}.jsonl`))).toBe(true);
    expect(worktreeMock.removeCalls).toHaveLength(0);
  });

  it('useWorktree: suggest-name failure leaves name empty for Main generation', async () => {
    const wtPath = path.join(tmpRoot, 'wt', 'generated-name');
    await fsp.mkdir(wtPath, { recursive: true });
    worktreeMock.detect = {
      isGitRepo: true,
      isInsideWorktree: false,
      gitInstalled: true,
      repoRoot: newWorkdir,
      currentBranch: 'dev',
    };
    worktreeMock.suggestedName = null;
    worktreeMock.createResult = { ok: true, meta: { path: wtPath } };

    const filePath = await writeBundleFile(await buildBundle());
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    await commitShareImport({
      draftId: inspect.draftId,
      workingDir: newWorkdir,
      projectsRootOverride: projectsRoot,
      sharedMediaRootOverride: sharedMediaRoot,
      useWorktree: true,
    });

    expect(worktreeMock.createCalls[0]?.name).toBe('');
  });

  it('useWorktree: non-git directory rejects with SHARE_WORKTREE_NOT_GIT before any write', async () => {
    worktreeMock.detect = { isGitRepo: false, isInsideWorktree: false, gitInstalled: true };
    const filePath = await writeBundleFile(await buildBundle());
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    await expect(
      commitShareImport({
        draftId: inspect.draftId,
        workingDir: newWorkdir,
        projectsRootOverride: projectsRoot,
        sharedMediaRootOverride: sharedMediaRoot,
        useWorktree: true,
      }),
    ).rejects.toMatchObject({ code: 'SHARE_WORKTREE_NOT_GIT' });
    expect(worktreeMock.createCalls).toHaveLength(0);
    expect(dbMock.txCalls).toHaveLength(0);
  });

  it('useWorktree: worktree create failure aborts import with SHARE_WORKTREE_FAILED', async () => {
    worktreeMock.detect = {
      isGitRepo: true,
      isInsideWorktree: false,
      gitInstalled: true,
      repoRoot: newWorkdir,
      currentBranch: 'main',
    };
    worktreeMock.createResult = { ok: false, error: { kind: 'unknown', message: 'boom' } };
    const filePath = await writeBundleFile(await buildBundle());
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    await expect(
      commitShareImport({
        draftId: inspect.draftId,
        workingDir: newWorkdir,
        projectsRootOverride: projectsRoot,
        sharedMediaRootOverride: sharedMediaRoot,
        useWorktree: true,
      }),
    ).rejects.toMatchObject({ code: 'SHARE_WORKTREE_FAILED' });
    expect(dbMock.txCalls).toHaveLength(0);
    expect(worktreeMock.removeCalls).toHaveLength(0);
  });

  it('useWorktree: later tx failure rolls back the created worktree', async () => {
    const wtPath = path.join(tmpRoot, 'wt', 'rollback-wt');
    await fsp.mkdir(wtPath, { recursive: true });
    worktreeMock.detect = {
      isGitRepo: true,
      isInsideWorktree: false,
      gitInstalled: true,
      repoRoot: newWorkdir,
      currentBranch: 'main',
    };
    worktreeMock.createResult = { ok: true, meta: { path: wtPath } };
    dbMock.txError = Object.assign(new Error('tx boom'), { code: 'INTERNAL' });

    const filePath = await writeBundleFile(await buildBundle());
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    await expect(
      commitShareImport({
        draftId: inspect.draftId,
        workingDir: newWorkdir,
        projectsRootOverride: projectsRoot,
        sharedMediaRootOverride: sharedMediaRoot,
        useWorktree: true,
      }),
    ).rejects.toBeTruthy();
    expect(worktreeMock.removeCalls).toHaveLength(1);
  });

  it('without useWorktree the session row keeps worktreePath null', async () => {
    const filePath = await writeBundleFile(await buildBundle());
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    await commitShareImport({
      draftId: inspect.draftId,
      workingDir: newWorkdir,
      projectsRootOverride: projectsRoot,
      sharedMediaRootOverride: sharedMediaRoot,
    });
    const session = (dbMock.txCalls[0].args as { session: Record<string, unknown> }).session;
    expect(session.worktreePath).toBeNull();
    expect(worktreeMock.createCalls).toHaveLength(0);
  });

  it('invalid draftPrefs enum values fall back to safe defaults', async () => {
    const filePath = await writeBundleFile(await buildBundle());
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    await commitShareImport({
      draftId: inspect.draftId,
      workingDir: newWorkdir,
      projectsRootOverride: projectsRoot,
      sharedMediaRootOverride: sharedMediaRoot,
      draftPrefs: { model: 'ok-model', effort: 'weird', permissionMode: 'weird' },
    });
    const session = (dbMock.txCalls[0].args as { session: Record<string, unknown> }).session;
    expect(session.model).toBe('ok-model');
    expect(session.effort).toBe('high');
    expect(session.permissionMode).toBe('auto');
  });

  interface OrcaTxArgs {
    session: Record<string, unknown>;
    messages: Array<{ content: string }>;
    orca?: {
      team: Record<string, unknown>;
      workers: Array<{
        record: Record<string, unknown>;
        session: Record<string, unknown>;
        messages: Array<{ content: string }>;
      }>;
    };
  }

  it('rebuilds only the paginated Codex session that depends on unbundled history', async () => {
    const zip = await JSZip.loadAsync(await buildBundle({ agentKind: 'codex', orcaWorker: { agentKind: 'codex' } }));
    const base = { thread_id: 'cccccccc-1111-2222-3333-666666666666', end_ordinal_exclusive: 2, end_byte_offset: 512 };
    const header = (id: string, historyBase: typeof base | null) => JSON.stringify({
      type: 'session_meta', payload: { id, history_mode: 'paginated', history_base: historyBase },
    });
    zip.file(`transcripts/codex/rollout-x-${SID}.jsonl`, header(SID, base));
    zip.file(`orca/workers/0/transcripts/codex/rollout-w-${WORKER_SID}.jsonl`, header(WORKER_SID, null) + '\r\n');
    const draft = await inspectShareFile(await writeBundleFile(await zip.generateAsync({ type: 'nodebuffer' })));
    if (draft.encrypted) throw Error('unexpected encrypted fixture');
    const result = await commitShareImport({ draftId: draft.draftId, workingDir: newWorkdir,
      projectsRootOverride: projectsRoot, sharedMediaRootOverride: sharedMediaRoot });

    expect(result.fidelity).toBe('partial');
    expect(codexMock.importCalls).toMatchObject([{ threadId: sharedId(WORKER_SID) }]);
    const tx = dbMock.txCalls[0].args as OrcaTxArgs;
    expect(tx.session).toMatchObject({ sdkSessionId: null, shareOriginId: `codex:${sharedId(SID)}` });
    expect(tx.messages.at(-1)).toMatchObject({ role: 'context_rebuild' });
    expect(tx.orca!.workers[0].session.sdkSessionId).toBe(sharedId(WORKER_SID));
  });

  it('orca bundle: lead + codex Worker + team graph land in one tx, running→idle', async () => {
    const filePath = await writeBundleFile(
      await buildBundle({ orcaWorker: { agentKind: 'codex', status: 'running' } }),
    );
    const inspect = await inspectShareFile(filePath);
    expect(inspect.encrypted).toBe(false);
    if (inspect.encrypted) return;
    expect(inspect.preview.orcaWorkerCount).toBe(1);

    const result = await commitShareImport({
      draftId: inspect.draftId,
      workingDir: newWorkdir,
      projectsRootOverride: projectsRoot,
      sharedMediaRootOverride: sharedMediaRoot,
      draftPrefs: { model: 'lead-model', effort: 'high', permissionMode: 'ask' },
    });
    expect(result.orcaWorkers).toBe(1);
    expect(result.fidelity).toBe('full');

    const key = newWorkdir.replace(/[^a-zA-Z0-9]/g, '-');
    expect(fs.existsSync(path.join(projectsRoot, key, `${sharedId(SID)}.jsonl`))).toBe(true);
    const codexCall = codexMock.importCalls.find(
      (c) => (c as { threadId: string }).threadId === sharedId(WORKER_SID),
    ) as { newCwd: string; title: string } | undefined;
    expect(codexCall).toBeDefined();
    expect(codexCall!.newCwd).toBe(newWorkdir);
    expect(codexCall!.title).toBe('Worker 1');

    expect(dbMock.txCalls).toHaveLength(1);
    const txArgs = dbMock.txCalls[0].args as OrcaTxArgs;
    expect(txArgs.session.orcaRole).toBe('lead');
    expect(txArgs.orca).toBeDefined();
    expect(txArgs.orca!.team.leadSessionId).toBe(txArgs.session.id);
    expect(txArgs.orca!.team.status).toBe('active');
    const worker = txArgs.orca!.workers[0];
    expect(worker.record.status).toBe('idle');
    expect(worker.record.role).toBe('developer');
    expect(worker.record.label).toBe('dev-1');
    expect(worker.record.focused).toBe(true);
    expect(worker.record.sessionId).toBe(worker.session.id);
    expect(worker.record.teamId).toBe(txArgs.orca!.team.id);
    expect(worker.session.orcaRole).toBe('worker');
    expect(worker.session.permissionMode).toBe('auto');
    expect(worker.session.agentKind).toBe('codex');
    expect(worker.session.workingDir).toBe(newWorkdir);
    expect(worker.session.sdkSessionId).toBe(sharedId(WORKER_SID));
    expect(worker.session.model).not.toBe('lead-model');
    expect(txArgs.session.model).toBe('lead-model');
    expect(worker.messages[0].content).toContain(blobUrlOf(IMG1_BYTES));
    expect(worker.messages[0].content).not.toContain('xdt-image://');
  });

  it.each(['cc', 'codex'] as const)(
    'migrates %s workers with independent identities, directories and target model routes',
    async (agentKind) => {
      const workerDir = path.join(tmpRoot, `migrated-${agentKind}-worker`);
      await fsp.mkdir(workerDir, { recursive: true });
      const inspected = await inspectShareFile(
        await writeBundleFile(
          await buildBundle({
            agentKind: 'pi',
            orcaWorker: {
              agentKind,
              snapshot: {
                migrationSourceId: 'source-worker',
                status: 'archived',
                workspaceKind: 'project',
              },
            },
          }),
        ),
      );
      const result = await commitShareImport(
        {
          draftId: inspected.draftId,
          workingDir: newWorkdir,
          projectsRootOverride: projectsRoot,
          sharedMediaRootOverride: sharedMediaRoot,
          piSessionsRootOverride: piSessionsRoot,
        },
        {
          sessionId: `migration-${agentKind}`,
          workingDir: newWorkdir,
          workers: [
            { sourceSessionId: 'source-worker', sessionId: 'target-worker', workingDir: workerDir },
          ],
          agentPrefs: {
            [agentKind]: {
              model: 'worker-model',
              providerId: 'worker-provider',
              effort: 'high',
              permissionMode: 'ask',
            },
          },
        },
      );
      expect(result.fidelity).toBe('full');
      const args = dbMock.txCalls[0].args as OrcaTxArgs;
      const worker = args.orca!.workers[0].session;
      expect(worker).toMatchObject({
        id: 'target-worker',
        workingDir: workerDir,
        status: 'archived',
        model: 'worker-model',
        providerId: 'worker-provider',
        permissionMode: agentKind === 'cc' ? 'default' : 'ask',
      });
      expect(worker.sdkSessionId).not.toBe(WORKER_SID);
      if (agentKind === 'cc')
        expect(
          fs.existsSync(
            path.join(
              projectsRoot,
              workerDir.replace(/[^a-zA-Z0-9]/g, '-'),
              `${worker.sdkSessionId}.jsonl`,
            ),
          ),
        ).toBe(true);
      else
        expect(codexMock.importCalls[0]).toMatchObject({
          threadId: worker.sdkSessionId,
          newCwd: workerDir,
        });
    },
  );

  it('orca bundle: worker resume id conflict → SHARE_CONFLICT; overwrite soft-deletes it', async () => {
    dbMock.conflictForResumeId = WORKER_SID;
    const filePath = await writeBundleFile(
      await buildBundle({ orcaWorker: { agentKind: 'codex' } }),
    );
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    await expect(
      commitShareImport({
        draftId: inspect.draftId,
        workingDir: newWorkdir,
        projectsRootOverride: projectsRoot,
        sharedMediaRootOverride: sharedMediaRoot,
      }),
    ).rejects.toMatchObject({ code: 'SHARE_CONFLICT' });
    expect(dbMock.txCalls).toHaveLength(0);

    const result = await commitShareImport({
      draftId: inspect.draftId,
      workingDir: newWorkdir,
      projectsRootOverride: projectsRoot,
      sharedMediaRootOverride: sharedMediaRoot,
      overwrite: true,
    });
    expect(result.orcaWorkers).toBe(1);
    expect(dbMock.txCalls).toHaveLength(1);
    const txArgs = dbMock.txCalls[0].args as OrcaTxArgs & {
      replaceSessions?: Array<{ id: string; status: string }>;
    };
    expect(txArgs.replaceSessions).toEqual([
      { id: 'existing-worker-session', status: 'active' },
    ]);
  });

  it('overwrite expands a conflicting Orca Worker to its complete previous graph', async () => {
    dbMock.conflictForResumeId = WORKER_SID;
    dbMock.conflictGraphRows = [
      { id: 'existing-lead', status: 'active' },
      { id: 'existing-worker-session', status: 'active' },
      { id: 'old-worker-archived', status: 'archived' },
    ];
    const filePath = await writeBundleFile(await buildBundle({ orcaWorker: { agentKind: 'codex' } }));
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;

    const result = await commitShareImport({
      draftId: inspect.draftId,
      workingDir: newWorkdir,
      projectsRootOverride: projectsRoot,
      sharedMediaRootOverride: sharedMediaRoot,
      overwrite: true,
    });

    expect(result.replacedSessions).toEqual([
      { id: 'existing-worker-session', status: 'active' },
      { id: 'existing-lead', status: 'active' },
      { id: 'old-worker-archived', status: 'archived' },
    ]);
    expect(
      dbMock.queryCalls.some(
        ({ sql, params }) =>
          sql.includes('JOIN orca_teams t ON t.id = w.team_id') &&
          sql.includes('WHERE w.session_id = ?') &&
          sql.includes('JOIN orca_teams t ON t.lead_session_id = l.id') &&
          params[0] === 'existing-worker-session' &&
          params[1] === 'existing-worker-session',
      ),
    ).toBe(true);
    const txArgs = dbMock.txCalls[0].args as {
      replaceSessions?: Array<{ id: string; status: string }>;
    };
    expect(txArgs.replaceSessions).toEqual(result.replacedSessions);
  });

  it('overwrite expands a conflicting Orca lead to its complete previous Worker graph', async () => {
    dbMock.conflictRow = { id: 'existing-lead', status: 'active' };
    dbMock.conflictGraphRows = [
      { id: 'old-worker-active', status: 'active' },
      { id: 'old-worker-archived', status: 'archived' },
    ];
    const filePath = await writeBundleFile(await buildBundle({ orcaWorker: { agentKind: 'codex' } }));
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;

    const result = await commitShareImport({
      draftId: inspect.draftId,
      workingDir: newWorkdir,
      projectsRootOverride: projectsRoot,
      sharedMediaRootOverride: sharedMediaRoot,
      overwrite: true,
    });

    expect(result.replacedSessions).toEqual([
      { id: 'existing-lead', status: 'active' },
      { id: 'old-worker-active', status: 'active' },
      { id: 'old-worker-archived', status: 'archived' },
    ]);
    const txArgs = dbMock.txCalls[0].args as {
      replaceSessions?: Array<{ id: string; status: string }>;
    };
    expect(txArgs.replaceSessions).toEqual(result.replacedSessions);
  });

  it('overwrite media cleanup removes every replaced session ref after commit', async () => {
    cindyMediaMock.removeSessionRefsIfDeletedCalls = [];

    await cleanupReplacedSessionMediaRefs([
      { id: 'old-lead' },
      { id: 'old-worker' },
    ], {} as never);

    expect(cindyMediaMock.removeSessionRefsIfDeletedCalls).toEqual([
      'old-lead',
      'old-worker',
    ]);
  });

  it('overwrite media cleanup isolates failures and continues with the remaining graph', async () => {
    cindyMediaMock.removeSessionRefsIfDeletedCalls = [];
    cindyMediaMock.removeSessionRefsErrorFor = 'old-lead';

    await expect(
      cleanupReplacedSessionMediaRefs([
        { id: 'old-lead' },
        { id: 'old-worker' },
      ], {} as never),
    ).resolves.toBeUndefined();

    expect(cindyMediaMock.removeSessionRefsIfDeletedCalls).toEqual([
      'old-lead',
      'old-worker',
    ]);
  });

  it('orca bundle: cc Worker transcripts land beside lead in the same re-sanitized dir', async () => {
    const filePath = await writeBundleFile(await buildBundle({ orcaWorker: { agentKind: 'cc', status: 'done' } }));
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    const result = await commitShareImport({
      draftId: inspect.draftId,
      workingDir: newWorkdir,
      projectsRootOverride: projectsRoot,
      sharedMediaRootOverride: sharedMediaRoot,
    });
    expect(result.fidelity).toBe('full');
    const key = newWorkdir.replace(/[^a-zA-Z0-9]/g, '-');
    expect(fs.existsSync(path.join(projectsRoot, key, `${sharedId(SID)}.jsonl`))).toBe(true);
    expect(fs.existsSync(path.join(projectsRoot, key, `${sharedId(WORKER_SID)}.jsonl`))).toBe(true);
    const txArgs = dbMock.txCalls[0].args as OrcaTxArgs;
    expect(txArgs.orca!.workers[0].record.status).toBe('done');
  });

  it('orca bundle: unsafe worker sdkSessionId rejects the whole bundle', async () => {
    const filePath = await writeBundleFile(
      await buildBundle({
        orcaWorker: { agentKind: 'cc' },
        manifest: {
          orca: {
            teamStatus: 'active',
            workers: [
              {
                index: 0,
                agentKind: 'cc',
                title: 'Worker 1',
                role: 'developer',
                label: 'dev-1',
                status: 'done',
                focused: false,
                sdkSessionIds: ['../../evil'],
                activeSdkSessionId: null,
                counts: { messages: 1 },
                transcripts: [{ sdkSessionId: '../../evil', path: 'orca/workers/0/transcripts/claude/x.jsonl' }],
              },
            ],
          },
        },
      }),
    );
    const inspect = await inspectShareFile(filePath);
    if (inspect.encrypted) return;
    await expect(
      commitShareImport({
        draftId: inspect.draftId,
        workingDir: newWorkdir,
        projectsRootOverride: projectsRoot,
        sharedMediaRootOverride: sharedMediaRoot,
      }),
    ).rejects.toMatchObject({ code: 'SHARE_FILE_INVALID' });
    expect(dbMock.txCalls).toHaveLength(0);
  });

  it('imports a plain ACP v3 bundle preserving plugin config and writing a hidden context_rebuild handoff', async () => {
    const toolResult = JSON.stringify({ content: [{ type: 'audio', mimeType: 'audio/wav', data: 'UklGRgAAAABXQVZF', transcript: 'spoken receipt' }] });
    const filePath = await writeBundleFile(
      await buildBundle({
        toolResult,
        agentKind: 'acp',
        providerId: 'acp-plugin:demo:codex',
        session: {
          model: 'acp-custom-model',
          effort: 'medium',
          providerId: 'acp-plugin:demo:codex',
        },
      }),
    );
    const inspect = await inspectShareFile(filePath);
    expect(inspect.encrypted).toBe(false);
    if (inspect.encrypted) return;
    expect(inspect.preview).toMatchObject({
      agentKind: 'acp',
      providerId: 'acp-plugin:demo:codex',
      fidelity: 'db-only',
    });

    const result = await commitShareImport({
      draftId: inspect.draftId,
      workingDir: newWorkdir,
      projectsRootOverride: projectsRoot,
      sharedMediaRootOverride: sharedMediaRoot,
      draftPrefs: {
        model: 'claude-sonnet-4-6',
        providerId: 'anthropic',
        effort: 'max',
        fastMode: true,
        planMode: true,
      },
    });
    expect(result.fidelity).toBe('db-only');
    expect(dbMock.txCalls).toHaveLength(1);
    const txArgs = dbMock.txCalls[0].args as {
      session: Record<string, unknown>;
      messages: Array<{ role: string; content: string; createdAt: number; rewindAt: number | null; agentKind: string | null }>;
    };
    expect(txArgs.session).toMatchObject({
      agentKind: 'acp',
      providerId: 'acp-plugin:demo:codex',
      model: 'acp-custom-model',
      effort: 'medium',
      fastMode: false,
      planModeEnabled: false,
      sdkSessionId: null,
      codexHistoryHasProductPrompt: null,
    });
    const handoffRow = txArgs.messages.find((m) => m.role === 'context_rebuild');
    expect(handoffRow).toBeDefined();
    expect(handoffRow!.rewindAt).toBe(handoffRow!.createdAt);
    expect(handoffRow!.agentKind).toBe('acp');
    const payload = JSON.parse(handoffRow!.content) as {
      consumed: boolean;
      reason: string;
      sourceAgentKind: string;
      sourceProviderId: string;
      handoff: string;
    };
    expect(payload).toMatchObject({
      consumed: false,
      reason: 'native-session-recovery',
      sourceAgentKind: 'acp',
      sourceProviderId: 'acp-plugin:demo:codex',
    });
    expect(payload.handoff).toContain('ok');
    expect(payload.handoff).toContain('spoken receipt');
    expect(payload.handoff).toContain('[audio omitted]');
    expect(payload.handoff).not.toContain('UklGRgAAAABXQVZF');
    expect(txArgs.messages.find((m) => m.role === 'tool_result')?.content).toBe(toolResult);
  });

  it('imports an Orca v3 bundle with CC lead and ACP worker, writing handoff only for the ACP worker', async () => {
    const filePath = await writeBundleFile(
      await buildBundle({
        agentKind: 'cc',
        orcaWorker: {
          agentKind: 'acp',
          providerId: 'acp-plugin:demo:worker',
          status: 'running',
          snapshot: {
            model: 'acp-w-model',
            effort: 'low',
            providerId: 'acp-plugin:demo:worker',
          },
        },
      }),
    );
    const inspect = await inspectShareFile(filePath);
    expect(inspect.encrypted).toBe(false);
    if (inspect.encrypted) return;
    expect(inspect.preview).toMatchObject({
      agentKind: 'cc',
      fidelity: 'partial',
      orcaWorkerCount: 1,
      hasAcpWorker: true,
    });

    const result = await commitShareImport({
      draftId: inspect.draftId,
      workingDir: newWorkdir,
      projectsRootOverride: projectsRoot,
      sharedMediaRootOverride: sharedMediaRoot,
    });
    expect(result.fidelity).toBe('partial');
    expect(result.orcaWorkers).toBe(1);
    const txArgs = dbMock.txCalls[0].args as {
      session: Record<string, unknown>;
      messages: Array<{ role: string }>;
      orca?: {
        workers: Array<{
          record: Record<string, unknown>;
          session: Record<string, unknown>;
          messages: Array<{ role: string; rewindAt: number | null; content: string }>;
        }>;
      };
    };
    expect(txArgs.messages.some((m) => m.role === 'context_rebuild')).toBe(false);
    const worker = txArgs.orca!.workers[0];
    expect(worker.record.status).toBe('idle');
    expect(worker.session).toMatchObject({
      agentKind: 'acp',
      providerId: 'acp-plugin:demo:worker',
      model: 'acp-w-model',
      effort: 'low',
      fastMode: false,
      sdkSessionId: null,
    });
    const workerHandoff = worker.messages.find((m) => m.role === 'context_rebuild');
    expect(workerHandoff).toBeDefined();
    expect(workerHandoff!.rewindAt).not.toBeNull();
    expect(JSON.parse(workerHandoff!.content)).toMatchObject({
      consumed: false,
      sourceAgentKind: 'acp',
      sourceProviderId: 'acp-plugin:demo:worker',
    });
  });

  it('migration import accepts ACP lead (db-only) and CC+ACP team (partial) while rejecting missing CC transcripts or unavailable ACP plugins', async () => {
    const acpFile = await writeBundleFile(
      await buildBundle({
        agentKind: 'acp',
        providerId: 'acp-plugin:demo:lead~ab12cd34',
        session: { providerId: 'acp-plugin:demo:lead~ab12cd34' },
      }),
    );
    const acpInspect = await inspectShareFile(acpFile);
    if (acpInspect.encrypted) return;
    await expect(
      commitShareImport(
        {
          draftId: acpInspect.draftId,
          workingDir: newWorkdir,
          projectsRootOverride: projectsRoot,
          sharedMediaRootOverride: sharedMediaRoot,
        },
        {
          sessionId: 'migrated-acp-missing',
          workingDir: newWorkdir,
          agentPrefs: { acp: { permissionMode: 'ask', planMode: false, fastMode: false } },
          availableAcpProviders: new Set(['acp-plugin:other:engine']),
        },
      ),
    ).rejects.toMatchObject({ message: 'MIGRATION_TARGET_MODEL_UNAVAILABLE' });

    const acpInspect2 = await inspectShareFile(acpFile);
    if (acpInspect2.encrypted) return;
    const acpRes = await commitShareImport(
      {
        draftId: acpInspect2.draftId,
        workingDir: newWorkdir,
        projectsRootOverride: projectsRoot,
        sharedMediaRootOverride: sharedMediaRoot,
      },
      {
        sessionId: 'migrated-acp-1',
        workingDir: newWorkdir,
        agentPrefs: { acp: { permissionMode: 'ask', planMode: false, fastMode: false } },
        availableAcpProviders: new Set(['acp-plugin:demo:lead']),
      },
    );
    expect(acpRes.fidelity).toBe('db-only');
    expect((dbMock.txCalls[0].args as { session: Record<string, unknown> }).session.providerId).toBe(
      'acp-plugin:demo:lead',
    );

    const missingWorkerPluginFile = await writeBundleFile(
      await buildBundle({
        agentKind: 'cc',
        orcaWorker: {
          agentKind: 'acp',
          providerId: 'acp-plugin:demo:worker',
          snapshot: { migrationSourceId: 'source-acp-w', workspaceKind: 'project' },
        },
        manifest: { exportFidelity: 'partial' },
      }),
    );
    const missingWorkerInspect = await inspectShareFile(missingWorkerPluginFile);
    if (missingWorkerInspect.encrypted) return;
    expect(missingWorkerInspect.preview.acpWorkerProviderIds).toEqual(['acp-plugin:demo:worker']);
    await expect(
      commitShareImport(
        {
          draftId: missingWorkerInspect.draftId,
          workingDir: newWorkdir,
          projectsRootOverride: projectsRoot,
          sharedMediaRootOverride: sharedMediaRoot,
        },
        {
          sessionId: 'migrated-missing-worker-plugin',
          workingDir: newWorkdir,
          workers: [
            { sourceSessionId: 'source-acp-w', sessionId: 'target-acp-w', workingDir: newWorkdir },
          ],
          agentPrefs: {
            cc: { model: 'm', providerId: 'p', permissionMode: 'default' },
            acp: { permissionMode: 'ask', planMode: false, fastMode: false },
          },
          availableAcpProviders: new Set(['acp-plugin:demo:lead']),
        },
      ),
    ).rejects.toMatchObject({ message: 'MIGRATION_TARGET_MODEL_UNAVAILABLE' });

    const brokenTeamFile = await writeBundleFile(
      await buildBundle({
        agentKind: 'cc',
        omitTranscript: true,
        orcaWorker: {
          agentKind: 'acp',
          snapshot: { migrationSourceId: 'source-acp-w', workspaceKind: 'project' },
        },
        manifest: { exportFidelity: 'partial' },
      }),
    );
    const brokenInspect = await inspectShareFile(brokenTeamFile);
    if (brokenInspect.encrypted) return;
    await expect(
      commitShareImport(
        {
          draftId: brokenInspect.draftId,
          workingDir: newWorkdir,
          projectsRootOverride: projectsRoot,
          sharedMediaRootOverride: sharedMediaRoot,
        },
        {
          sessionId: 'migrated-broken-team',
          workingDir: newWorkdir,
          workers: [
            { sourceSessionId: 'source-acp-w', sessionId: 'target-acp-w', workingDir: newWorkdir },
          ],
          agentPrefs: {
            cc: { model: 'm', providerId: 'p', permissionMode: 'default' },
            acp: { permissionMode: 'ask', planMode: false, fastMode: false },
          },
          availableAcpProviders: new Set(['acp-plugin:demo:worker']),
        },
      ),
    ).rejects.toMatchObject({ message: 'MIGRATION_INCOMPLETE_CONTEXT' });
  });
});
