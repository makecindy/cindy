import { randomUUID } from 'node:crypto';
import path from 'node:path';

import {
  AcpAuthRequiredError,
  AcpNativeSessionUnsupportedError,
  AcpRequestTimeoutError,
  AcpRpcError,
  type AcpHistoryMessage,
  type AcpNativeSessionInfo,
  type Maker,
} from '@cindy/maker-core';
import { redactDiagnosticText } from '@cindy/maker-shared/diagnostic-events';

import { parsePluginEngineProviderId } from '../../shared/pluginEngineProviderId.js';
import { offersOriginalSessions, PLUGIN_ENGINE_AGENT_KIND, type PluginEngineView } from '../../shared/pluginEngines.js';
import type { OriginalSessionIssue, OriginalSessionList, OriginalSessionOpening } from '../../shared/sessionImport.js';
import { normalizeWorkingDirForStorage } from '../../shared/workingDir.js';
import { recordPrRefsForImportedMessages } from '../git-context/prRefsStore.js';
import { createLogger } from '../logger.js';
import type { listPluginEngineViewsForAdmission } from '../maker-ipc/pluginEnginesIpc.js';
import { effectivePluginEnginePool, readPluginEngineBinding } from '../plugin-engine-accounts/store.js';
import { checkImportDirectory } from './checkImportDirectory.js';
import { pickPluginEngineRoute } from './executor.js';
import { invalidateImportScan } from './scan.js';
import { captureImportRequest, importRuntime, withImportRequest } from './sessionImportOwnership.js';
import { makeTitle } from './sources/common.js';
import { SOURCE_ADAPTERS } from './sources/index.js';
import type { NormalizedMessage } from './types.js';
import { createMessageSink, runImportTx, writeImportCards } from './writer.js';

const log = createLogger('original-sessions');
const DETAIL_MAX_CHARS = 200;

export interface OriginalSessionsPorts {
  maker(): Pick<Maker, 'listPluginEngineSessions' | 'attachPluginEngineSession'> | null;
  engines: typeof listPluginEngineViewsForAdmission;
}

type ImportRequest = ReturnType<typeof captureImportRequest>;

let listed: { scope: string; byEngine: Map<string, Map<string, AcpNativeSessionInfo>> } | null = null;
const opening = new Map<string, Promise<OriginalSessionOpening>>();

const scopeOf = (request: ImportRequest) => JSON.stringify([request.owner, request.epoch]);

function listedSessions(request: ImportRequest, providerId: string): Map<string, AcpNativeSessionInfo> {
  const scope = scopeOf(request);
  if (listed?.scope !== scope) listed = { scope, byEngine: new Map() };
  let sessions = listed.byEngine.get(providerId);
  if (!sessions) listed.byEngine.set(providerId, sessions = new Map());
  return sessions;
}

class OriginalSessionError extends Error {
  constructor(readonly issue: OriginalSessionIssue) {
    super(issue);
  }
}

function describeFailure(error: unknown, action: 'list' | 'open'): { issue: OriginalSessionIssue; detail: string | null } {
  const issue = error instanceof OriginalSessionError ? error.issue
    : error instanceof AcpAuthRequiredError ? 'signed-out'
      : error instanceof AcpRequestTimeoutError ? 'timeout'
        : error instanceof AcpNativeSessionUnsupportedError ? 'cannot-continue' : 'failed';
  log.warn('original session request failed', { action, issue, errorType: error instanceof Error ? error.name : typeof error });
  const detail = error instanceof AcpRpcError && error.peerMessage
    ? redactDiagnosticText(error.peerMessage, DETAIL_MAX_CHARS) || null : null;
  return { issue, detail };
}

async function findEngine(ports: OriginalSessionsPorts, providerId: string) {
  const ref = parsePluginEngineProviderId(providerId);
  const engines = ref && !ref.suffix && !ref.hostProviderId ? await ports.engines(providerId) : [];
  const engine = engines.find(view => view.providerId === providerId);
  const maker = ports.maker();
  const pool = engine && effectivePluginEnginePool(engine.key);
  const usable = !!engine && !!pool && offersOriginalSessions(engine) && !pool.placement?.default
    && pool.accounts.some(account => account.id === 'default' && !account.paused);
  if (!ref || !engine || !maker || !usable) throw new OriginalSessionError('engine-unavailable');
  return { ref, engine, maker, engines };
}

const boundAccount = (engine: PluginEngineView, id: string) => readPluginEngineBinding(engine.key, `native:${id}`)?.accountId;

function runsOnDefaultAccount(providerId: string, id: string, engine: PluginEngineView): boolean {
  const ref = parsePluginEngineProviderId(providerId);
  if (ref?.engineKey !== engine.key) return false;
  return (boundAccount(engine, id) ?? (ref.suffix ? null : 'default')) === 'default';
}

async function readTaskLinks(request: ImportRequest, engine: PluginEngineView, ids: ReadonlySet<string>) {
  const sources = SOURCE_ADAPTERS.filter(adapter => adapter.preferredPluginEngine?.(engine)).map(adapter => adapter.id);
  const [copied, bound] = await Promise.all([
    sources.length ? request.dbClient.query<{ id: string }>(`
      SELECT i.source_session_id AS id
      FROM session_imports i JOIN sessions s ON s.id = i.session_id
      WHERE s.status != 'deleted' AND s.hidden_at IS NULL AND i.source IN (${sources.map(() => '?').join(',')})
    `, sources) : [],
    request.dbClient.query<{ taskId: string; providerId: string; id: string; hidden: number }>(`
      SELECT id AS taskId, provider_id AS providerId, sdk_session_id AS id, hidden_at IS NOT NULL AS hidden
      FROM sessions
      WHERE agent_kind = ? AND status != 'deleted' AND sdk_session_id IS NOT NULL
        AND remote_host_id IS NULL AND agent_device_id IS NULL
    `, [PLUGIN_ENGINE_AGENT_KIND]),
  ]);
  const linked = bound.filter(task => ids.has(task.id) && runsOnDefaultAccount(task.providerId, task.id, engine));
  const tasks = new Map(linked.filter(task => !task.hidden).map(task => [task.id, task.taskId]));
  return {
    tasks,
    inBackground: new Set(linked.filter(task => task.hidden && !tasks.has(task.id)).map(task => task.id)),
    copies: new Set(copied.map(copy => copy.id)),
  };
}

export async function listOriginalSessions(
  ports: OriginalSessionsPorts,
  input: { providerId: string; cwd?: string },
): Promise<OriginalSessionList> {
  const request = captureImportRequest();
  try {
    const { engine, maker } = await findEngine(ports, input.providerId);
    const result = await maker.listPluginEngineSessions(input);
    request.preSend();
    const known = listedSessions(request, input.providerId);
    if (!input.cwd) known.clear();
    for (const session of result.sessions) known.set(session.sessionId, session);
    const { tasks, copies, inBackground } = await readTaskLinks(request, engine, new Set(result.sessions.map(session => session.sessionId)));
    request.preSend();
    return {
      listable: result.supported,
      canContinue: result.access !== 'none',
      truncated: result.truncated,
      sessions: result.sessions.filter(session => !inBackground.has(session.sessionId)).map(session => ({
        id: session.sessionId,
        title: makeTitle(session.title ?? '', '') || null,
        cwd: session.cwd,
        updatedAt: session.updatedAt ?? null,
        taskId: tasks.get(session.sessionId) ?? null,
        copied: copies.has(session.sessionId),
      })).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)),
      issue: null,
      detail: null,
    };
  } catch (error) {
    request.preSend();
    return { listable: false, canContinue: false, sessions: [], truncated: false, ...describeFailure(error, 'list') };
  }
}

function toRow(message: AcpHistoryMessage, index: number): NormalizedMessage {
  const row = { key: `h${index}`, createdAt: 0 };
  switch (message.role) {
    case 'user':
      return { ...row, role: 'user', content: message.text, agentMeta: { sourcePlugin: message.sourcePlugin, engineReported: true } };
    case 'thinking':
      return { ...row, role: 'thinking', content: { text: message.text, durationMs: 0, isRedacted: false } };
    case 'tool_use':
      return { ...row, role: 'tool_use', content: message.content, toolUseId: message.toolUseId };
    case 'tool_result':
      return { ...row, role: 'tool_result', content: message.text, toolUseId: message.toolUseId, agentMeta: { toolResultIsError: message.isError } };
    default:
      return { ...row, role: 'assistant', content: message.text };
  }
}

async function attach(ports: OriginalSessionsPorts, request: ImportRequest, providerId: string, id: string): Promise<OriginalSessionOpening> {
  const { ref, engine, engines, maker } = await findEngine(ports, providerId);
  const { tasks, inBackground } = await readTaskLinks(request, engine, new Set([id]));
  request.preSend();
  const existing = tasks.get(id);
  if (existing) return { taskId: existing, history: null, issue: null, detail: null };
  const session = listedSessions(request, providerId).get(id);
  if (!session || inBackground.has(id)) throw new OriginalSessionError('not-listed');
  if ((boundAccount(engine, id) ?? 'default') !== 'default') throw new OriginalSessionError('other-account');
  const directory = path.isAbsolute(session.cwd) && await checkImportDirectory(session.cwd, new AbortController().signal);
  request.preSend();
  if (!directory) throw new OriginalSessionError(directory === null ? 'directory-unconfirmed' : 'missing-dir');
  const route = pickPluginEngineRoute(view => view.providerId === providerId, undefined, engines);
  if (!route) throw new OriginalSessionError('engine-unavailable');
  const { history, title } = await maker.attachPluginEngineSession({
    providerId, sessionId: id, cwd: session.cwd, sourcePlugin: { pluginId: ref.ghostId, name: engine.name },
  });
  request.preSend();

  const now = Date.now();
  const updatedAt = session.updatedAt ?? now;
  const startAt = Math.max(2, updatedAt - history.length - 1);
  const firstQuestion = history.find(message => message.role === 'user')?.text ?? '';
  const shown = history.some(message => message.role === 'user' || message.role === 'assistant');
  const taskId = `imp-${PLUGIN_ENGINE_AGENT_KIND}-${randomUUID()}`;
  try {
    await runImportTx({
      action: 'begin',
      now,
      session: {
        id: taskId,
        title: makeTitle(title ?? session.title ?? '', '') || makeTitle(firstQuestion, engine.name),
        workingDir: normalizeWorkingDirForStorage(session.cwd) ?? session.cwd,
        workspaceKind: 'project',
        model: route.model,
        providerId: route.providerId,
        effort: route.effort,
        permissionMode: route.permissionMode,
        status: 'active',
        tokensUsed: 0,
        userSendAt: updatedAt,
        agentKind: route.agentKind,
        createdAt: startAt,
        updatedAt,
      },
      record: {
        source: `opening:${providerId}`, sourceSessionId: id, fingerprint: null, version: null,
        mode: 'native', originalCwd: session.cwd, requestId: null, replaceInterrupted: true,
      },
    });
    const sink = createMessageSink({ sessionId: taskId, agentKind: route.agentKind, startAt, beforeWrite: request.preSend });
    for (const [index, message] of history.entries()) await sink.push(toRow(message, index));
    await sink.flush();
    request.preSend();
    await recordPrRefsForImportedMessages(taskId, request);
    await writeImportCards({
      sessionId: taskId,
      agentKind: route.agentKind,
      firstCreatedAt: sink.firstCreatedAt || startAt,
      lastCreatedAt: sink.lastCreatedAt || startAt,
      meta: {
        source: providerId, sourceLabel: engine.name, importedAt: now, originalCwd: session.cwd, mode: 'native',
        harness: route.agentKind, harnessLabel: engine.name, originalHistory: shown ? 'shown' : 'unavailable',
      },
    });
    await runImportTx({
      action: 'commit', sessionId: taskId, now: Date.now(), status: 'ready', mode: 'native', issue: null, unhide: true,
      source: providerId,
      sessionPatch: { sdkSessionId: id, onlyIfHidden: true },
    });
  } catch (error) {
    await runImportTx({ action: 'abort', sessionId: taskId }).catch(() => {
      log.warn('original session cleanup failed', { taskId });
    });
    throw error;
  }
  request.preSend();
  invalidateImportScan();
  importRuntime().sessionCreated(taskId);
  return { taskId, history: shown ? 'shown' : 'unavailable', issue: null, detail: null };
}

export async function openOriginalSession(
  ports: OriginalSessionsPorts,
  { providerId, id }: { providerId: string; id: string },
): Promise<OriginalSessionOpening> {
  const request = captureImportRequest();
  const key = JSON.stringify([scopeOf(request), providerId, id]);
  const active = opening.get(key);
  if (active) return active;
  const work = withImportRequest(request, () => attach(ports, request, providerId, id)).catch((error: unknown) => {
    request.preSend();
    return { taskId: null, history: null, ...describeFailure(error, 'open') };
  }).finally(() => opening.delete(key));
  opening.set(key, work);
  return work;
}
