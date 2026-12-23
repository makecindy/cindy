import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { eq, getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import WebSocket from 'ws';
import {
  BaseAgent,
  Maker,
  type AgentEvent,
  type AgentSessionHandle,
  type Capabilities,
  type EngineKind,
  type InteractionResolver,
  type Logger as MakerLogger,
  type SendOptions,
  type SessionMeta,
  type SessionStorage,
  type StartSessionOptions,
  type UsageSnapshot,
  type UserMessage,
} from '@cindy/maker-core';
import {
  Scheduler,
  type FireContext,
  type FireResult,
  type Schedule,
  type ScheduleRunner,
} from '@cindy/maker-scheduler';
import type { ProviderView } from '@cindy/model-providers';
import { DeviceLinkError } from '@cindy/device-link';
import { validateGhostManifest } from '@cindy/plugin-protocol';
import { commitVolatileAppSession, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { configurePluginHarnessRegistry, reconcilePluginHarnesses } from '../../../desktop/src/main/cindy-brain/pluginHarnesses.js';
import { setRemoteBotSessionLookup } from '../../../desktop/src/main/device-link/remoteBotSessionBoundary.js';
import { isDeviceLinkInvoke } from '../../../desktop/src/main/device-link/invoke-context.js';
import { isSessionSharedTaskActive, setSharedTaskDispatchHost } from '../../../desktop/src/main/device-link/sharedTaskDispatch.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { readRemoteBotSessionAccess, readRemoteBotSessionAccessBatch } from '../../../desktop/src/main/localDb/ipc/botRemoteSessionAccess.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import {
  agentInputQueueSnapshots,
  botDelegations,
  botDirectMessages,
  botDirectMessageThreads,
  botProfiles,
  botProfileVersions,
  botRuntimeSnapshots,
  botSessionLinks,
  messages,
  orcaRemoteOpens,
  orcaTeams,
  orcaWorkerCreationReservations,
  orcaWorkers,
  pluginTaskRequests,
  projectAliases,
  recentWorkdirs,
  scheduleRuns,
  schedules,
  scheduleSessionLatestRuns,
  sessions,
  sessionTaskTags,
  taskTags,
} from '../../../desktop/src/main/localDb/schema.js';
import { setSessionOpeningModelAdmission } from '../../../desktop/src/main/localDb/sessionOpening.js';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { isSharedGuestTurnActive, markSharedGuestSteer } from '../../../desktop/src/main/maker-host/sharedGuestTurnRegistry.js';
import { admitDispatchedPluginEngineTarget } from '../../../desktop/src/main/maker-ipc/pluginEngineSessionAdmission.js';
import { listPluginEngineViews } from '../../../desktop/src/main/maker-ipc/pluginEnginesIpc.js';
import { createScheduleOperations } from '../../../desktop/src/main/maker-ipc/scheduleOperationsCore.js';
import { FeishuScheduleStorage as DrizzleScheduleStorage } from '../../../desktop/src/main/scheduler-host/feishuScheduleStorage.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { DeviceLinkDeviceView } from '../../../desktop/src/shared/deviceLinkIpc.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostGroupTaskTool } from '../agent/group-task-tool.js';
import { createHostCrossDeviceRequestCapturer, createHostToolService } from '../agent/host-tools.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createHostOrcaMcp } from '../agent/orca-mcp.js';
import { createHostOrca } from '../agent/orca.js';
import { createHostRemoteWorker } from '../agent/orca-remote-worker.js';
import { createHostSessionHandoff } from '../agent/session-handoff.js';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostDeviceLink } from '../device-link.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostService } from '../service.mjs';

export interface ObservedModelRequest {
  seq: number;
  hostId: string;
  agentKind: EngineKind;
  providerId: string | null;
  model: string;
  sessionId: string;
  text: string;
}

export interface LocalTestModelServer {
  url: string;
  requests: ObservedModelRequest[];
  clear(): void;
  close(): Promise<void>;
}

function parseDirectiveFields(text: string, prefix: string): Record<string, string> | null {
  const start = text.indexOf(`[${prefix}`);
  if (start < 0) return null;
  const end = text.indexOf(']', start);
  if (end < 0) return null;
  const inner = text.slice(start + prefix.length + 1, end).trim();
  const out: Record<string, string> = {};
  for (const token of inner.split(/\s+/)) {
    const eqIdx = token.indexOf('=');
    if (eqIdx > 0) {
      out[token.slice(0, eqIdx)] = token.slice(eqIdx + 1);
    }
  }
  return out;
}

export function computeDynamicReplyDigest(params: {
  nonce: string;
  hostId: string;
  agentKind: string;
  providerId: string | null;
  model: string;
}): string {
  const hash = createHash('sha256')
    .update(`${params.nonce}|${params.hostId}|${params.agentKind}|${params.providerId ?? 'default'}|${params.model}`)
    .digest('hex')
    .slice(0, 16);
  return `dynamic-reply::${params.hostId}::${params.agentKind}::${params.providerId ?? 'default'}::${params.model}::${hash}`;
}

export function computeDynamicQuestionDigest(params: {
  nonce: string;
  hostId: string;
  model: string;
}): string {
  const hash = createHash('sha256')
    .update(`question|${params.nonce}|${params.hostId}|${params.model}`)
    .digest('hex')
    .slice(0, 16);
  return `dynamic-question::${params.hostId}::${params.model}::${hash}`;
}

export async function startLocalTestModelServer(): Promise<LocalTestModelServer> {
  const requests: ObservedModelRequest[] = [];
  let seq = 0;

  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || !req.url?.startsWith('/models/')) {
      res.writeHead(404);
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          hostId: string;
          agentKind: EngineKind;
          providerId: string | null;
          model: string;
          sessionId: string;
          text: string;
        };
        const record: ObservedModelRequest = {
          seq: ++seq,
          hostId: body.hostId,
          agentKind: body.agentKind,
          providerId: body.providerId,
          model: body.model,
          sessionId: body.sessionId,
          text: body.text,
        };
        requests.push(record);

        const toolCalls: Array<{ server: string; tool: string; args: Record<string, unknown> }> = [];
        let assistantText = `ack::${body.hostId}::${body.agentKind}::${body.providerId ?? 'default'}::${body.model}`;

        const invokeMcp = parseDirectiveFields(body.text, 'DIRECTIVE:INVOKE_MCP');
        if (invokeMcp?.payload) {
          const decoded = JSON.parse(Buffer.from(invokeMcp.payload, 'base64url').toString('utf8')) as {
            server: string;
            tool: string;
            args: Record<string, unknown>;
          };
          toolCalls.push(decoded);
          assistantText = `invoked::${decoded.server}::${decoded.tool}`;
        }

        const delegateLocal = parseDirectiveFields(body.text, 'DIRECTIVE:DELEGATE_LOCAL');
        if (delegateLocal) {
          const childMsg = `[DIRECTIVE:REPLY_BACK replyTo=${body.sessionId} nonce=${delegateLocal.nonce} useReceipt=true] solve nonce=${delegateLocal.nonce}`;
          toolCalls.push({
            server: 'cindy_helper',
            tool: 'send_to_session',
            args: {
              agent_kind: delegateLocal.targetAgent,
              ...(delegateLocal.targetProvider ? { provider_id: delegateLocal.targetProvider } : {}),
              model: delegateLocal.targetModel,
              title: delegateLocal.title || `Delegated-${delegateLocal.nonce}`,
              message: childMsg,
            },
          });
          assistantText = `delegated-local::${delegateLocal.nonce}`;
        }

        const delegateRemote = parseDirectiveFields(body.text, 'DIRECTIVE:DELEGATE_REMOTE');
        if (delegateRemote) {
          const replyTo = `${body.hostId}::${body.sessionId}`;
          const childDirective = delegateRemote.mode === 'question'
            ? `[DIRECTIVE:ASK_FOLLOWUP replyTo=${replyTo} nonce=${delegateRemote.nonce}]`
            : `[DIRECTIVE:REPLY_BACK replyTo=${replyTo} nonce=${delegateRemote.nonce}]`;
          toolCalls.push({
            server: 'cindy_helper',
            tool: 'send_to_session',
            args: {
              device: delegateRemote.device,
              ...(delegateRemote.targetAgent ? { agent_kind: delegateRemote.targetAgent } : {}),
              ...(delegateRemote.targetProvider ? { provider_id: delegateRemote.targetProvider } : {}),
              ...(delegateRemote.targetModel ? { model: delegateRemote.targetModel } : {}),
              ...(delegateRemote.workingDir ? { working_dir: delegateRemote.workingDir } : {}),
              title: delegateRemote.title || `Remote-${delegateRemote.nonce}`,
              message: `${childDirective} work nonce=${delegateRemote.nonce}`,
            },
          });
          assistantText = `delegated-remote::${delegateRemote.device}::${delegateRemote.nonce}`;
        }

        const continueRemote = parseDirectiveFields(body.text, 'DIRECTIVE:CONTINUE_REMOTE');
        if (continueRemote) {
          const replyTo = `${body.hostId}::${body.sessionId}`;
          const childDirective = continueRemote.mode === 'question'
            ? `[DIRECTIVE:ASK_FOLLOWUP replyTo=${replyTo} nonce=${continueRemote.nonce}]`
            : `[DIRECTIVE:REPLY_BACK replyTo=${replyTo} nonce=${continueRemote.nonce}]`;
          toolCalls.push({
            server: 'cindy_helper',
            tool: 'send_to_session',
            args: {
              target_session_id: continueRemote.target,
              message: `${childDirective} followup nonce=${continueRemote.nonce}`,
            },
          });
          assistantText = `continued-remote::${continueRemote.target}::${continueRemote.nonce}`;
        }

        const replyBack = parseDirectiveFields(body.text, 'DIRECTIVE:REPLY_BACK');
        if (replyBack) {
          const digest = computeDynamicReplyDigest({
            nonce: replyBack.nonce,
            hostId: body.hostId,
            agentKind: body.agentKind,
            providerId: body.providerId,
            model: body.model,
          });
          toolCalls.push({
            server: 'cindy_helper',
            tool: 'send_to_session',
            args: {
              target_session_id: replyBack.replyTo,
              message: digest,
              ...(replyBack.useReceipt === 'true' ? { receipt_status: 'done' } : {}),
            },
          });
          assistantText = digest;
        }

        const askFollowup = parseDirectiveFields(body.text, 'DIRECTIVE:ASK_FOLLOWUP');
        if (askFollowup) {
          const question = computeDynamicQuestionDigest({
            nonce: askFollowup.nonce,
            hostId: body.hostId,
            model: body.model,
          });
          toolCalls.push({
            server: 'cindy_helper',
            tool: 'send_to_session',
            args: {
              target_session_id: askFollowup.replyTo,
              message: question,
            },
          });
          assistantText = question;
        }

        const reverseDispatch = parseDirectiveFields(body.text, 'DIRECTIVE:REVERSE_DISPATCH');
        if (reverseDispatch) {
          const replyTo = `${body.hostId}::${body.sessionId}`;
          toolCalls.push({
            server: 'cindy_helper',
            tool: 'send_to_session',
            args: {
              device: reverseDispatch.device,
              ...(reverseDispatch.targetAgent ? { agent_kind: reverseDispatch.targetAgent } : {}),
              ...(reverseDispatch.targetModel ? { model: reverseDispatch.targetModel } : {}),
              ...(reverseDispatch.workingDir ? { working_dir: reverseDispatch.workingDir } : {}),
              title: reverseDispatch.title || `Reverse-${reverseDispatch.nonce}`,
              message: `[DIRECTIVE:REPLY_BACK replyTo=${replyTo} nonce=${reverseDispatch.nonce}] reverse nonce=${reverseDispatch.nonce}`,
            },
          });
          assistantText = `reverse-dispatched::${reverseDispatch.device}::${reverseDispatch.nonce}`;
        }

        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, assistantText, toolCalls }));
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: String(error) }));
      }
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    clear() {
      requests.length = 0;
    },
    close() {
      server.closeAllConnections?.();
      return new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

class AsyncEventQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<(res: IteratorResult<T>) => void> = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.items.push(item);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()!({ value: undefined as unknown as T, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length > 0) {
          return Promise.resolve({ value: this.items.shift()!, done: false });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined as unknown as T, done: true });
        }
        return new Promise<IteratorResult<T>>(resolve => {
          this.waiters.push(resolve);
        });
      },
    };
  }
}

interface HttpModelTestAgentDeps {
  kind: EngineKind;
  hostId: string;
  modelServerUrl: string;
  availableModels: Array<{ id: string; label: string }>;
  invokeHostMcpTool: (params: {
    sessionId: string;
    sessionInstanceId: string;
    agentKind: EngineKind;
    workingDir: string;
    server: string;
    tool: string;
    args: Record<string, unknown>;
  }) => Promise<Record<string, unknown>>;
  getSessionInstanceId: (sessionId: string) => string;
  onToolOutcome?: (record: {
    sessionId: string;
    server: string;
    tool: string;
    args: Record<string, unknown>;
    result: Record<string, unknown>;
  }) => void;
}

class LocalHttpTestAgent extends BaseAgent {
  readonly kind: EngineKind;
  readonly capabilities: Capabilities;
  private readonly agentDeps: HttpModelTestAgentDeps;

  constructor(agentDeps: HttpModelTestAgentDeps) {
    super({
      binaryPath: process.execPath,
      runtimeConfig: { memoryEnabled: false },
    } as any);
    this.agentDeps = agentDeps;
    this.kind = agentDeps.kind;
    this.capabilities = {
      availableModels: agentDeps.availableModels,
      planMode: { supported: true, mechanism: 'native' },
      sameTurnSteer: { supported: true },
    } as unknown as Capabilities;
  }

  async startSession(opts: StartSessionOptions): Promise<AgentSessionHandle> {
    const queue = new AsyncEventQueue<AgentEvent>();
    let currentModel = opts.model || this.agentDeps.availableModels[0]?.id || 'default';
    let currentProviderId: string | null = opts.providerId ?? null;
    let planMode = Boolean(opts.planMode);
    let running = false;
    const sessionId = opts.sessionId ?? randomUUID();
    const kind = this.kind;
    const hostId = this.agentDeps.hostId;
    const modelServerUrl = this.agentDeps.modelServerUrl;
    const invokeHostMcpTool = this.agentDeps.invokeHostMcpTool;
    const getSessionInstanceId = this.agentDeps.getSessionInstanceId;
    const onToolOutcome = this.agentDeps.onToolOutcome;
    const workingDir = opts.workingDir || '';

    const handle: AgentSessionHandle = {
      id: `sdk-${sessionId}`,
      requestSessionId: sessionId,
      agentKind: kind,
      get model() {
        return currentModel;
      },
      send: async (message: UserMessage, _sendOpts?: SendOptions) => {
        running = true;
        const text = typeof message === 'string'
          ? message
          : typeof message.content === 'string'
            ? message.content
            : JSON.stringify(message.content);
        const routeSegment = encodeURIComponent(currentProviderId ?? 'default');
        const modelSegment = encodeURIComponent(currentModel);
        const resp = await fetch(`${modelServerUrl}/models/${routeSegment}/${modelSegment}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            hostId,
            agentKind: kind,
            providerId: currentProviderId,
            model: currentModel,
            sessionId,
            text,
          }),
        });
        const payload = await resp.json() as {
          ok: boolean;
          assistantText: string;
          toolCalls?: Array<{ server: string; tool: string; args: Record<string, unknown> }>;
        };
        if (!payload.ok) {
          running = false;
          queue.push({ type: 'error', source: kind, data: { message: 'test model server failed' } } as AgentEvent);
          return;
        }
        const instanceId = getSessionInstanceId(sessionId);
        for (const call of payload.toolCalls ?? []) {
          const toolUseId = `tu-${randomUUID().slice(0, 8)}`;
          queue.push({
            type: 'tool_use',
            source: kind,
            data: { id: toolUseId, name: `mcp__${call.server}__${call.tool}`, input: call.args },
          } as AgentEvent);
          const result = await invokeHostMcpTool({
            sessionId,
            sessionInstanceId: instanceId,
            agentKind: kind,
            workingDir,
            server: call.server,
            tool: call.tool,
            args: call.args,
          });
          onToolOutcome?.({ sessionId, server: call.server, tool: call.tool, args: call.args, result });
          queue.push({
            type: 'tool_result',
            source: kind,
            data: { toolUseId, content: JSON.stringify(result), isError: result.ok === false },
          } as AgentEvent);
        }
        queue.push({
          type: 'text',
          source: kind,
          data: { content: payload.assistantText },
        } as AgentEvent);
        running = false;
        queue.push({
          type: 'done',
          source: kind,
          data: { result: payload.assistantText, status: 'completed' },
        } as AgentEvent);
      },
      steer: async (message: UserMessage, sendOpts?: SendOptions) => {
        await handle.send(message, sendOpts);
      },
      abort: async () => {
        running = false;
      },
      close: async () => {
        running = false;
        queue.close();
      },
      events: () => queue,
      getUsageSnapshot: (): UsageSnapshot => ({
        tokenUsage: 2,
        contextTokens: 2,
        contextWindow: 100_000,
        costUsd: 0,
      }),
      setInteractionResolver: (_resolver: InteractionResolver) => {},
      setModel: async (model: string, modelOpts?: { providerId?: string | null }) => {
        currentModel = model;
        if (modelOpts && 'providerId' in modelOpts) currentProviderId = modelOpts.providerId ?? null;
      },
      setPlanMode: async (enabled: boolean) => {
        planMode = enabled;
      },
      getPlanMode: () => planMode,
      getExecutionPlanMode: () => planMode,
      isTurnRunning: () => running,
      hasAcceptedMcpServer: (name: string) => name === 'cindy_helper' || name === 'cindy_scheduler',
    };
    return handle;
  }
}

export interface RealLoopbackHostConfig {
  deviceId: string;
  deviceName?: string;
  ownerId: string;
  relayUrl?: string;
  modelServerUrl: string;
  peers?: DeviceLinkDeviceView[];
  providers?: ProviderView[];
  includeAcpPlugin?: boolean;
  initialProjectDir?: string;
  initialCompanion?: { botId: string; sessionId: string; name: string; model: string; agentKind: 'cc' | 'codex' | 'pi'; providerId: string };
  hiddenCompanion?: { botId: string; sessionId: string; name: string };
  initialSessions?: Array<{ id: string; title: string; agentKind: 'cc' | 'codex' | 'pi' | 'acp'; model: string; providerId?: string | null; workingDir?: string }>;
}

function createAllTables(sqlite: Database.Database): void {
  for (const table of [
    sessions,
    messages,
    botProfiles,
    botProfileVersions,
    botRuntimeSnapshots,
    botSessionLinks,
    botDelegations,
    botDirectMessageThreads,
    botDirectMessages,
    recentWorkdirs,
    projectAliases,
    schedules,
    scheduleRuns,
    scheduleSessionLatestRuns,
    orcaTeams,
    orcaWorkers,
    orcaRemoteOpens,
    orcaWorkerCreationReservations,
    agentInputQueueSnapshots,
    taskTags,
    sessionTaskTags,
    pluginTaskRequests,
  ]) {
    const cols = Object.values(getTableColumns(table));
    const pkCols = cols.filter(col => col.primary);
    const colDefs = cols.map(col => `"${col.name}" ${col.getSQLType()}${pkCols.length === 1 && col.primary ? ' PRIMARY KEY' : ''}`);
    if (pkCols.length > 1) {
      colDefs.push(`PRIMARY KEY (${pkCols.map(col => `"${col.name}"`).join(',')})`);
    }
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${colDefs.join(',')})`);
  }
  sqlite.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
}

function createSqliteSessionStorage(sqlite: Database.Database): SessionStorage {
  const toMeta = (row: Record<string, any>): SessionMeta => ({
    id: row.id,
    agentKind: row.agent_kind === 'cc' ? 'claude-code' : row.agent_kind,
    workDir: row.working_dir || '',
    title: row.title || row.id,
    model: row.model || '',
    providerId: row.provider_id ?? null,
    effort: row.effort || undefined,
    permissionMode: row.permission_mode || 'ask',
    fastMode: row.fast_mode === 'ultrafast' ? 'ultrafast' : Boolean(row.fast_mode),
    planMode: Boolean(row.plan_mode_enabled),
    sdkSessionId: row.sdk_session_id || undefined,
    createdAt: row.created_at || 1,
    updatedAt: row.updated_at || 1,
  });
  return {
    async create(meta) {
      const now = Date.now();
      const existing = sqlite.prepare('SELECT * FROM sessions WHERE id = ?').get(meta.id) as Record<string, any> | undefined;
      if (!existing) {
        sqlite.prepare(
          'INSERT INTO sessions(id,title,source,status,agent_kind,model,provider_id,working_dir,permission_mode,plan_mode_enabled,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        ).run(
          meta.id,
          meta.title || meta.id,
          'desktop',
          'active',
          meta.agentKind === 'claude-code' ? 'cc' : meta.agentKind,
          meta.model || '',
          meta.providerId ?? null,
          meta.workDir || '',
          meta.permissionMode ?? 'ask',
          meta.planMode ? 1 : 0,
          now,
          now,
        );
      }
      return { ...meta, createdAt: now, updatedAt: now };
    },
    async get(id) {
      const row = sqlite.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Record<string, any> | undefined;
      return row ? toMeta(row) : null;
    },
    async list() {
      const rows = sqlite.prepare('SELECT * FROM sessions').all() as Array<Record<string, any>>;
      return rows.map(toMeta);
    },
    async update(id, patch) {
      const now = Date.now();
      const sets: string[] = ['updated_at = ?'];
      const vals: unknown[] = [now];
      if (patch.model !== undefined) { sets.push('model = ?'); vals.push(patch.model); }
      if (patch.providerId !== undefined) { sets.push('provider_id = ?'); vals.push(patch.providerId); }
      if (patch.sdkSessionId !== undefined) { sets.push('sdk_session_id = ?'); vals.push(patch.sdkSessionId); }
      if (patch.permissionMode !== undefined) { sets.push('permission_mode = ?'); vals.push(patch.permissionMode); }
      if (patch.planMode !== undefined) { sets.push('plan_mode_enabled = ?'); vals.push(patch.planMode ? 1 : 0); }
      vals.push(id);
      sqlite.prepare(`UPDATE sessions SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
      const row = sqlite.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Record<string, any>;
      return toMeta(row);
    },
    async compareAndClearSdkSessionId(id, expectedSdkSessionId) {
      const info = sqlite.prepare('UPDATE sessions SET sdk_session_id = NULL WHERE id = ? AND sdk_session_id = ?').run(id, expectedSdkSessionId);
      return info.changes > 0;
    },
    async delete(id) {
      sqlite.prepare('UPDATE sessions SET status = ? WHERE id = ?').run('deleted', id);
    },
  };
}

export function defaultSyntheticProviders(hostTag: string): ProviderView[] {
  return [
    {
      id: 'provider-a',
      name: `Provider A (${hostTag})`,
      source: 'builtin',
      protocol: 'anthropic',
      configured: true,
      connected: true,
      enabled: true,
      active: true,
      agents: ['claude-code'],
      models: {
        'claude-code': [{ id: 'claude-model-a', name: 'Claude Model A', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true }],
        codex: [],
        pi: [],
      },
      routing: { 'claude-code': { kind: 'api' } },
      disabledModels: [],
      access: { kind: 'api-key' },
    } as unknown as ProviderView,
    {
      id: 'provider-b',
      name: `Provider B (${hostTag})`,
      source: 'user',
      protocol: 'openai-responses',
      configured: true,
      connected: true,
      enabled: true,
      active: true,
      agents: ['codex', 'pi'],
      models: {
        'claude-code': [],
        codex: [{ id: 'codex-model-b', name: 'Codex Model B', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true }],
        pi: [{ id: 'pi-model-b', name: 'Pi Model B', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true }],
      },
      routing: { codex: { kind: 'api' }, pi: { kind: 'api' } },
      disabledModels: [],
      access: { kind: 'api-key' },
    } as unknown as ProviderView,
    {
      id: 'provider-disconnected',
      name: `Disconnected Provider (${hostTag})`,
      source: 'user',
      protocol: 'openai-responses',
      configured: true,
      connected: false,
      enabled: true,
      active: false,
      agents: ['codex'],
      models: {
        'claude-code': [],
        codex: [{ id: 'offline-model-x', name: 'Offline Model X', efforts: ['medium'], defaultEffort: 'medium', defaultEnabled: true }],
        pi: [],
      },
      routing: { codex: { kind: 'api' } },
      disabledModels: [],
      access: { kind: 'api-key' },
    } as unknown as ProviderView,
  ];
}

export function registerSyntheticAcpPlugin(dataDir: string, opts: {
  pluginId?: string;
  harnessId?: string;
  modelId?: string;
  unavailable?: boolean;
} = {}) {
  const pluginId = opts.pluginId ?? 'fixture-plugin';
  const harnessId = opts.harnessId ?? 'antigravity';
  const modelId = opts.modelId ?? 'gemini-acp-b';
  const parsed = validateGhostManifest({
    schemaVersion: 3,
    minCindyVersion: '0.1.61',
    id: pluginId,
    name: 'Fixture Plugin',
    version: '1.0.0',
    entry: 'main.js',
    node: { entry: 'worker.js', protocol: 'json-rpc-stdio', entries: ['acp.js'] },
    harnesses: [
      {
        id: harnessId,
        name: 'Fixture ACP Engine',
        protocol: 'acp',
        entry: 'acp.js',
      },
    ],
  });
  if (!parsed.ok) {
    throw new Error(`Invalid synthetic ACP manifest: ${JSON.stringify(parsed)}`);
  }
  const ghost = {
    manifest: parsed.manifest,
    dir: dataDir,
    enabled: true,
    approval: { state: 'approved' as const, revision: '00000000-0000-4000-8000-000000000002' },
    approvedHarnesses: [harnessId],
    approvedNode: true,
  };
  configurePluginHarnessRegistry({
    listGhosts: () => [ghost] as never,
    isAvailable: () => !opts.unavailable,
    uiLocale: () => 'en',
    readAvailability: () => ({
      harnesses: [{
        id: harnessId,
        available: !opts.unavailable,
        modes: ['auto'],
        models: [{ id: modelId, name: 'Gemini ACP B', efforts: ['medium', 'high'], defaultEffort: 'medium' }],
      }],
    }) as never,
    spawn: async () => { throw new Error('synthetic loopback test does not spawn ACP binary'); },
  });
  reconcilePluginHarnesses([ghost] as never);
  return `acp-plugin:${installedGhostStoragePart(ghost as never)}:${harnessId}`;
}

export function unwrapFramePayload(frame: any): any {
  const payload = frame?.payload;
  if (payload && typeof payload === 'object' && typeof payload.data === 'string') {
    try {
      return JSON.parse(payload.data);
    } catch {
      return payload;
    }
  }
  return payload;
}

export async function waitUntil(condition: () => boolean | Promise<boolean>, timeoutMs = 15_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await nextTurn();
  }
}

export async function createRealLoopbackHostNode(config: RealLoopbackHostConfig) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `cindy-real-host-${config.deviceId}-`)));
  const profileDir = path.join(root, 'profile');
  const appDataDir = path.join(root, 'appdata');
  const projectDir = config.initialProjectDir ?? path.join(root, 'workspace');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(appDataDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });

  configureUserDataDir(profileDir);
  configureAppDataDir(appDataDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: config.ownerId });
  commitVolatileAppSession('cloud', config.ownerId);

  const activeSharedTaskSessions = new Set<string>();
  const guestTurnReleases = new Map<string, () => void>();
  setSharedTaskDispatchHost({
    activeSharedTaskIds: () => [...activeSharedTaskSessions],
    detail: (id: string) => (activeSharedTaskSessions.has(id) ? { sessionId: id } : undefined),
  } as any);

  const sqlite = new Database(':memory:');
  createAllTables(sqlite);
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite, { schema }) });
  setCurrentDbClient(db, config.ownerId);
  setRemoteBotSessionLookup(readRemoteBotSessionAccess, readRemoteBotSessionAccessBatch);

  const providers = config.providers ?? defaultSyntheticProviders(config.deviceId);
  let acpProviderId: string | null = null;
  if (config.includeAcpPlugin !== false) {
    acpProviderId = registerSyntheticAcpPlugin(appDataDir);
  }

  setSessionOpeningModelAdmission(async body => body);

  sqlite.prepare('INSERT INTO recent_workdirs(path,last_used_at) VALUES (?,?)').run(projectDir, Date.now());
  sqlite.prepare('INSERT INTO project_aliases(project_key,alias,updated_at) VALUES (?,?,?)').run(
    projectDir,
    `Project-${config.deviceId}`,
    Date.now(),
  );

  const companionBotIds = new Set<string>();
  if (config.initialCompanion) {
    const c = config.initialCompanion;
    companionBotIds.add(c.botId);
    sqlite.prepare(
      'INSERT INTO sessions(id,title,source,status,agent_kind,model,provider_id,working_dir,permission_mode,plan_mode_enabled,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,1,1)',
    ).run(c.sessionId, c.name, 'bot', 'active', c.agentKind, c.model, c.providerId, projectDir, 'ask', 0);
    sqlite.prepare(
      'INSERT INTO bot_profiles(id,display_name,description,avatar,avatar_color,status,hidden_at,current_version,canonical_session_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,1,1)',
    ).run(c.botId, c.name, '', '🤖', 'violet', 'active', null, 1, c.sessionId);
    sqlite.prepare(
      'INSERT INTO bot_session_links(id,bot_id,session_id,profile_version,role,archived_at,created_at) VALUES (?,?,?,?,?,?,1)',
    ).run(`link-${c.botId}`, c.botId, c.sessionId, 1, 'canonical', null);
  }
  if (config.hiddenCompanion) {
    const h = config.hiddenCompanion;
    sqlite.prepare(
      'INSERT INTO sessions(id,title,source,status,agent_kind,model,provider_id,working_dir,permission_mode,plan_mode_enabled,hidden_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,1,1,1)',
    ).run(h.sessionId, h.name, 'bot', 'active', 'cc', 'claude-model-a', 'provider-a', projectDir, 'ask', 0);
    sqlite.prepare(
      'INSERT INTO bot_profiles(id,display_name,description,avatar,avatar_color,status,hidden_at,current_version,canonical_session_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,1,1)',
    ).run(h.botId, h.name, '', '🤖', 'violet', 'active', 1, 1, h.sessionId);
    sqlite.prepare(
      'INSERT INTO bot_session_links(id,bot_id,session_id,profile_version,role,archived_at,created_at) VALUES (?,?,?,?,?,?,1)',
    ).run(`link-${h.botId}`, h.botId, h.sessionId, 1, 'canonical', null);
  }
  for (const s of config.initialSessions ?? []) {
    sqlite.prepare(
      'INSERT INTO sessions(id,title,source,status,agent_kind,model,provider_id,working_dir,permission_mode,plan_mode_enabled,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,1,1)',
    ).run(s.id, s.title, 'desktop', 'active', s.agentKind, s.model, s.providerId ?? null, s.workingDir ?? projectDir, 'ask', 0);
  }

  const toolOutcomes: Array<{
    sessionId: string;
    server: string;
    tool: string;
    args: Record<string, unknown>;
    result: Record<string, unknown>;
  }> = [];

  let hostTools!: ReturnType<typeof createHostToolService>;
  let maker!: Maker;

  const invokeHostMcpTool: HttpModelTestAgentDeps['invokeHostMcpTool'] = async ({
    sessionId,
    sessionInstanceId,
    agentKind,
    workingDir,
    server,
    tool,
    args,
  }) => {
    const provider = hostTools.providers.find(p => p.name === server);
    if (!provider?.toHostTools) {
      return { ok: false, errorCode: 'NOT_FOUND', message: `MCP server ${server} not found` };
    }
    const tools = provider.toHostTools({
      agentKind,
      workingDir,
      sessionId,
      sessionInstanceId,
    });
    const res = await tools.call(tool, args);
    const block = res.content.find(item => item.type === 'text');
    if (!block || typeof block.text !== 'string') return { ok: false, errorCode: 'INVALID_RESPONSE' };
    try {
      return JSON.parse(block.text) as Record<string, unknown>;
    } catch {
      return { ok: false, errorCode: 'INVALID_RESPONSE', raw: block.text };
    }
  };

  const silentLogger: MakerLogger = {
    trace() {},
    debug() {},
    info() {},
    warn() {},
    error() {},
    fatal() {},
    child() { return silentLogger; },
  };

  const agentDefs: Array<{ kind: EngineKind; models: Array<{ id: string; label: string }> }> = [
    { kind: 'claude-code', models: [{ id: 'claude-model-a', label: 'Claude Model A' }] },
    { kind: 'codex', models: [{ id: 'codex-model-b', label: 'Codex Model B' }] },
    { kind: 'pi', models: [{ id: 'pi-model-b', label: 'Pi Model B' }] },
    { kind: 'acp', models: [{ id: 'gemini-acp-b', label: 'Gemini ACP B' }] },
  ];

  const agentsRecord: Partial<Record<EngineKind, BaseAgent>> = {};
  for (const def of agentDefs) {
    agentsRecord[def.kind] = new LocalHttpTestAgent({
      kind: def.kind,
      hostId: config.deviceId,
      modelServerUrl: config.modelServerUrl,
      availableModels: def.models,
      invokeHostMcpTool,
      getSessionInstanceId: sid => maker.getSession(sid)?.instanceId ?? '',
      onToolOutcome: rec => toolOutcomes.push(rec),
    });
  }

  const sessionStorage = createSqliteSessionStorage(sqlite);
  maker = new Maker({
    agents: agentsRecord,
    storage: sessionStorage,
    logger: silentLogger,
  });

  const hubEvents: Array<Record<string, unknown>> = [];
  const inputQueue = createInputQueue({
    getMaker: () => maker,
    statDirectory: async (dir: string) => fs.promises.stat(dir || projectDir),
    readSession: async (sessionId: string) => {
      const row = sqlite.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId) as Record<string, any> | undefined;
      if (!row) return null;
      const botLink = sqlite.prepare('SELECT bot_id FROM bot_session_links WHERE session_id = ? AND archived_at IS NULL LIMIT 1').get(sessionId) as { bot_id?: string } | undefined;
      return {
        id: row.id,
        status: row.status,
        source: row.source,
        agentKind: row.agent_kind === 'cc' ? 'claude-code' : row.agent_kind,
        model: row.model || '',
        workingDir: row.working_dir || projectDir,
        providerId: row.provider_id ?? null,
        effort: row.effort || undefined,
        permissionMode: row.permission_mode || 'ask',
        fastMode: row.fast_mode === 'ultrafast' ? 'ultrafast' : Boolean(row.fast_mode),
        planModeEnabled: Boolean(row.plan_mode_enabled),
        sdkSessionId: row.sdk_session_id || undefined,
        botId: botLink?.bot_id ?? null,
        companionEligible: Boolean(botLink?.bot_id && companionBotIds.has(botLink.bot_id)),
        companionReady: Boolean(botLink?.bot_id && companionBotIds.has(botLink.bot_id)),
      };
    },
    persistMessage: async (sessionId: string, msg: Record<string, any>) => {
      const id = msg.id || randomUUID();
      const clientId = msg.clientId ?? null;
      const role = msg.role || 'user';
      const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '');
      const now = Date.now();
      sqlite.prepare(
        'INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES (?,?,?,?,?,?,?)',
      ).run(
        id,
        sessionId,
        clientId,
        role,
        JSON.stringify(content),
        msg.agentMeta ? JSON.stringify(msg.agentMeta) : null,
        now,
      );
      if (role === 'user') {
        sqlite.prepare('UPDATE sessions SET user_send_at = ?, updated_at = ? WHERE id = ?').run(now, now, sessionId);
      }
      return { id, sessionId, clientId, role, content, createdAt: now };
    },
    readAuthorizationHistory: async (sessionId: string) => {
      const rows = sqlite.prepare('SELECT id, role, content, client_id FROM messages WHERE session_id = ? ORDER BY rowid ASC').all(sessionId) as Array<Record<string, any>>;
      return rows.map(row => ({
        id: row.id,
        role: row.role,
        clientId: row.client_id ?? undefined,
        content: row.content,
      }));
    },
    sent: () => {},
    admitLocalRoute: async () => {},
    hub: { publish: (event: Record<string, unknown>) => hubEvents.push(event) },
  });

  const scheduleFires: Array<{ scheduleId: string; runId: string; firedAt: number; completed: boolean; resultText?: string }> = [];
  const scheduleGates = new Map<string, { promise: Promise<void>; release: () => void }>();
  let holdNextScheduleRun = false;

  const scheduleRunner: ScheduleRunner = {
    async fire(schedule: Schedule, ctx: FireContext): Promise<FireResult> {
      const entry = {
        scheduleId: schedule.id,
        runId: ctx.runId,
        firedAt: ctx.firedAt,
        completed: false,
        resultText: undefined as string | undefined,
      };
      scheduleFires.push(entry);
      if (holdNextScheduleRun) {
        const deferred = Promise.withResolvers<void>();
        scheduleGates.set(ctx.runId, { promise: deferred.promise, release: deferred.resolve });
        await deferred.promise;
        scheduleGates.delete(ctx.runId);
      }
      const digest = createHash('sha256')
        .update(`schedule-run|${config.deviceId}|${schedule.id}|${ctx.runId}`)
        .digest('hex')
        .slice(0, 12);
      const resultText = `schedule-executed::${config.deviceId}::${schedule.id}::${ctx.runId}::${digest}`;
      entry.completed = true;
      entry.resultText = resultText;
      return {
        sessionId: `sched-session-${ctx.runId}`,
        resultText,
      };
    },
  };

  const scheduleStorage = new DrizzleScheduleStorage(
    () => db.drizzle,
    () => {},
  );
  const scheduler = new Scheduler({
    storage: scheduleStorage,
    runner: scheduleRunner,
    logger: silentLogger,
    passive: true,
  });
  await scheduler.start();

  const scheduleOps = createScheduleOperations({
    withScheduler: fn => fn({ scheduler, storage: scheduleStorage }),
    isRemoteInvoke: () => isDeviceLinkInvoke(),
    hookPathDeps: {
      resolveSessionWorkDir: async () => projectDir,
      stabilizeCommand: async ({ command }) => command,
    },
    broadcast: () => {},
    warn: () => {},
  });

  const worktree = createHostWorktreeLifecycle(profileDir);
  const makeSessionHandoff = (isSelfDeviceId: (id: string) => boolean) => createHostSessionHandoff({
    input: inputQueue,
    worktree,
    readProviders: async () => providers,
    agents: () => ['claude-code', 'codex', 'pi'],
    hasCindyAiApiKey: () => false,
    isSelfDeviceId,
    captureCompanionDelivery: async botId => (companionBotIds.has(botId) ? () => {} : null),
    assertProviderExecutionSupported: () => {},
    broadcastCreated: () => {},
  });
  const sessionHandoff = makeSessionHandoff(id => id === config.deviceId);

  const groupTaskTool = createHostGroupTaskTool({
    activeInput: id => inputQueue.activeGroupInput(id),
    isActiveInputAccountScoped: id => inputQueue.isActiveInputAccountScoped(id),
    provenance: id => inputQueue.acceptedInputProvenance(id),
    isTaskCardOpener: () => false,
    handoff: () => sessionHandoff,
    authority: {
      authorizeOwnerAction: async () => null,
      deny: () => new Error('denied'),
      reportTaskCreated: () => {},
    } as any,
    deviceId: () => config.deviceId,
    readSource: async id => sessionStorage.get(id),
  });

  const currentPeerViews: DeviceLinkDeviceView[] = [
    {
      deviceId: config.deviceId,
      name: config.deviceName ?? `Host-${config.deviceId}`,
      platform: 'linux',
      app: 'cindy',
      appVersion: '0.1.198',
      lastSeenAt: null,
      online: true,
      busy: false,
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: true,
    },
    ...(config.peers ?? []),
  ];

  const runtimeSelection = {
    admitLocalRoute: async () => {},
    setOrcaWorkerRuntime: async () => {},
    pendingSwitches: { clear() {}, get() { return undefined; } },
  } as any;
  const modelGroups = {
    sessionStart: { prepare: async () => null, attach: () => {} },
  } as any;

  let hostLink: ReturnType<typeof createHostDeviceLink> | null = null;
  const hostOrca = createHostOrca({
    profileDir,
    ownerDir: profileDir,
    current: () => true,
    getMaker: () => maker,
    input: inputQueue,
    selection: runtimeSelection,
    modelGroups: modelGroups.sessionStart,
    assertProviderExecutionSupported: () => {},
    readProviderViews: async () => providers,
    readClaudeApiKey: () => null,
    admitPluginEngine: input => admitDispatchedPluginEngineTarget(input, listPluginEngineViews(), readModelDisableOverrides()),
    selfDeviceId: () => config.deviceId,
    remoteInvoke: async (peer, channel, args, assertRequestCurrent) => {
      if (!hostLink) throw new Error('[DEVICE_LINK_NOT_CONNECTED] Worker execution computer is unavailable');
      return hostLink.invokeRemoteWorker(peer, channel, args, assertRequestCurrent);
    },
    listDevices: async () => {
      if (!hostLink) throw new Error('[DEVICE_LINK_NOT_CONNECTED] Device directory is unavailable');
      return hostLink.listAccountDevices();
    },
    hasConfirmationChannel: () => false,
    t: key => key,
    publish: () => {},
  });
  await hostOrca.initialize();

  const eventHub = createEventHub();
  if (config.relayUrl) {
    hostLink = createHostDeviceLink({
      profileDir,
      worktree,
      version: '0.1.198',
      getWsUrl: () => config.relayUrl!,
      getToken: async () => `synthetic-${config.deviceId}`,
      canRegister: () => true,
      invoke: createHostService({}),
      subscribe: eventHub.subscribe,
      listAccountDeviceViews: async () => ({
        devices: currentPeerViews.map(d => ({ ...d })),
      }),
      createWebSocket: (address: string, headers: Record<string, string>) => new WebSocket(address, { headers }),
      isBusyForProjectArchive: () => false,
      readMachineStatus: async () => ({
        cpuCount: 4,
        cpuPercent: 0,
        memoryTotalBytes: 8_000_000_000,
        memoryUsedBytes: 1_000_000_000,
        activeTurns: maker.listActiveSessions().filter(s => s.isTurnRunning()).length,
        uptimeSeconds: 10,
        platform: process.platform,
        arch: process.arch,
      }),
      sessionInTurn: (id: string) => maker.getSession(id)?.isTurnRunning() === true,
      hasPendingInteraction: () => false,
      sessionHandoff: makeSessionHandoff,
      schedules: scheduleOps,
      getOrca: () => hostOrca,
      remoteWorker: (request: any) => createHostRemoteWorker({
        input: inputQueue,
        modelGroups: modelGroups.sessionStart,
        assertProviderExecutionSupported: () => {},
        admitLocalRoute: runtimeSelection.admitLocalRoute,
        publish: () => {},
      }, request),
    } as any);
  }

  const orcaMcp = createHostOrcaMcp({
    orca: hostOrca,
    getMaker: () => maker,
    readProviderViews: async () => providers,
    readSessionActivity: async () => null,
    selection: runtimeSelection,
    persistUserMessage: async () => {},
    wireSession: () => {},
    forwardRemoteWorkerTool: async () => { throw new Error('unused'); },
  } as any);

  let nonOwnerGroupSessionId: string | null = null;
  const isSessionCallerBlocked = (id: string) => (
    !inputQueue.isActiveInputAccountScoped(id)
    || isSessionSharedTaskActive(id)
    || isSharedGuestTurnActive(id)
    || id === nonOwnerGroupSessionId
  );

  const confirmations = createHostConfirmations({ current: () => true });
  hostTools = createHostToolService({
    profileDir,
    ownerId: config.ownerId,
    owner: () => ({ dataOwnerId: config.ownerId, ownerGeneration: 1 }),
    current: () => true,
    deviceId: () => config.deviceId,
    getGhost: () => null,
    getSession: id => maker.getSession(id),
    confirmations,
    scheduler: { getScheduler: () => scheduler },
    groupTasks: groupTaskTool,
    isSessionCallerBlocked,
    taskActions: {
      input: id => inputQueue.taskActionInput(id),
    },
    taskModels: async params => {
      const id = params.callerSessionId;
      if (!id || isSessionCallerBlocked(id) || isAppSessionBoundaryPending()) {
        return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Task unavailable' };
      }
      return orcaMcp.listTaskModels(params);
    },
    ...(hostLink
      ? {
          crossDevice: {
            canUseDeviceLink: () => hostLink!.canUseAccountDeviceDirectory(),
            isBoundaryPending: isAppSessionBoundaryPending,
            listDeviceDirectory: () => hostLink!.listAccountDeviceDirectory(),
            captureAccess: () => () => {},
            invokeScheduleRead: (peer, channel, args, req) =>
              hostLink!.invokeSameAccountScheduleRead(peer, channel, args, req),
            invokeScheduleCall: (peer, channel, args, req) =>
              hostLink!.invokeSameAccountScheduleCall(peer, channel, args, req),
            invokeTool: (peer, channel, args, req) =>
              hostLink!.invokeSameAccountTool(peer, channel, args, req),
            inboundAccessBlock: peer => hostLink!.inboundAccessBlock(peer),
            captureRequest: createHostCrossDeviceRequestCapturer({
              getAcceptedInputProvenance: sessionId => inputQueue.acceptedInputProvenance(sessionId),
              getSession: sessionId => maker.getSession(sessionId),
              isSessionCallerBlocked,
              isActiveInputOwnerContinuation: sessionId => inputQueue.isActiveInputOwnerContinuation(sessionId),
            }),
          },
          invokeRemote: (peer, channel, args, req) =>
            hostLink!.invokeSameAccountTool(peer, channel, args, req),
        }
      : {}),
    t: key => key,
  });

  if (hostLink) {
    await hostLink.setEnabled(true);
    await waitUntil(() => hostLink!.state().status === 'online', 10_000, `${config.deviceId} device link online`);
  }

  return {
    deviceId: config.deviceId,
    profileDir,
    projectDir,
    acpProviderId,
    sqlite,
    db,
    maker,
    inputQueue,
    scheduler,
    scheduleOps,
    scheduleFires,
    hostTools,
    hostLink,
    toolOutcomes,
    hubEvents,
    currentPeerViews,
    setHoldNextScheduleRun(hold: boolean) {
      holdNextScheduleRun = hold;
    },
    releaseAllScheduleGates() {
      for (const gate of scheduleGates.values()) gate.release();
    },
    setBlockedStates(opts: { sharedSessionId?: string | null; guestSessionId?: string | null; nonOwnerGroupId?: string | null }) {
      if (opts.sharedSessionId !== undefined && opts.sharedSessionId !== null) {
        activeSharedTaskSessions.add(opts.sharedSessionId);
      }
      if (opts.guestSessionId !== undefined && opts.guestSessionId !== null) {
        guestTurnReleases.get(opts.guestSessionId)?.();
        const release = markSharedGuestSteer({
          id: opts.guestSessionId,
          instanceId: maker.getSession(opts.guestSessionId)?.instanceId ?? `guest-${opts.guestSessionId}`,
        });
        guestTurnReleases.set(opts.guestSessionId, release);
      }
      if (opts.nonOwnerGroupId !== undefined) {
        nonOwnerGroupSessionId = opts.nonOwnerGroupId;
      }
    },
    clearBlockedStates(sessionId: string) {
      activeSharedTaskSessions.delete(sessionId);
      guestTurnReleases.get(sessionId)?.();
      guestTurnReleases.delete(sessionId);
      if (nonOwnerGroupSessionId === sessionId) nonOwnerGroupSessionId = null;
    },
    async enqueueUserTurn(sessionId: string, text: string, clientId = `user-${randomUUID().slice(0, 8)}`) {
      await inputQueue.enqueue(sessionId, { clientId, text }, undefined, undefined, undefined, () => {});
    },
    async runMcpInRealTurn(server: string, tool: string, args: Record<string, unknown>, sessionId: string) {
      const startIndex = toolOutcomes.length;
      const encoded = Buffer.from(JSON.stringify({ server, tool, args }), 'utf8').toString('base64url');
      const clientId = `mcp-${tool}-${randomUUID().slice(0, 8)}`;
      await inputQueue.enqueue(sessionId, {
        clientId,
        text: `[DIRECTIVE:INVOKE_MCP payload=${encoded}] invoke ${server}.${tool}`,
      });
      await waitUntil(
        () => toolOutcomes.slice(startIndex).some(o => o.sessionId === sessionId && o.server === server && o.tool === tool),
        15_000,
        `real turn MCP ${server}.${tool}`,
      );
      await waitUntil(
        () => !maker.getSession(sessionId)?.isTurnRunning(),
        10_000,
        `real turn settle after ${server}.${tool}`,
      );
      return toolOutcomes.slice(startIndex).find(
        o => o.sessionId === sessionId && o.server === server && o.tool === tool,
      )!.result;
    },
    async callMcpAsSession(server: string, tool: string, args: Record<string, unknown>, sessionId: string) {
      const live = maker.getSession(sessionId);
      return invokeHostMcpTool({
        sessionId,
        sessionInstanceId: live?.instanceId ?? '',
        agentKind: live?.agentKind ?? 'claude-code',
        workingDir: projectDir,
        server,
        tool,
        args,
      });
    },
    async createIsolatedSchedule(input: { id?: string; name: string; prompt: string }) {
      const created = await scheduler.create({
        name: input.name,
        prompt: input.prompt,
        kind: 'cron',
        cronExpr: '0 0 1 1 *',
        timezone: 'UTC',
        manual: true,
        recurring: false,
        useWorktree: false,
        agentKind: 'pi',
        workingDir: projectDir,
        notify: { desktop: false, feishu: false },
      });
      return created;
    },
    readDbState() {
      const sessionRows = sqlite.prepare('SELECT id, title, source, status, agent_kind, model, provider_id, working_dir FROM sessions ORDER BY rowid ASC').all();
      const messageRows = sqlite.prepare('SELECT id, session_id, client_id, role, content, agent_meta, created_at FROM messages ORDER BY rowid ASC').all();
      const runRows = sqlite.prepare('SELECT id, schedule_id, status, result_text, error_msg FROM schedule_runs ORDER BY rowid ASC').all();
      return { sessions: sessionRows, messages: messageRows, scheduleRuns: runRows, scheduleFires, toolOutcomes };
    },
    async close() {
      for (const gate of scheduleGates.values()) gate.release();
      for (const release of guestTurnReleases.values()) release();
      guestTurnReleases.clear();
      activeSharedTaskSessions.clear();
      setSharedTaskDispatchHost(null);
      await scheduler.stop();
      hostTools.close();
      await hostLink?.stop();
      await maker.shutdown().catch(() => {});
      reconcilePluginHarnesses([]);
      clearCurrentDbClient(db);
      commitVolatileAppSession('signed-out', null, true);
      sqlite.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

export interface SpawnedLoopbackPeerClient {
  call<T = any>(method: string, params?: Record<string, unknown>): Promise<T>;
  close(): Promise<void>;
}

export async function spawnLoopbackHostPeer(config: RealLoopbackHostConfig): Promise<SpawnedLoopbackPeerClient> {
  const hostRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const scriptPath = fileURLToPath(import.meta.url);
  const child: ChildProcessWithoutNullStreams = spawn(
    process.execPath,
    ['--import', './src/loaders/test-region.mjs', '--import', 'tsx', '--import', './src/loaders/register-raw.mjs', scriptPath, '--worker'],
    {
      cwd: hostRoot,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    },
  );
  const stderrChunks: string[] = [];
  child.stderr.on('data', chunk => stderrChunks.push(chunk.toString('utf8')));
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  let nextId = 1;
  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{"rpc":true,')) return;
    try {
      const msg = JSON.parse(trimmed) as { rpc: true; id: number; ok: boolean; result?: any; error?: string };
      const waiter = pending.get(msg.id);
      if (!waiter) return;
      pending.delete(msg.id);
      if (msg.ok) waiter.resolve(msg.result);
      else waiter.reject(new Error(msg.error || 'Peer RPC error'));
    } catch {
      return;
    }
  });
  child.once('exit', code => {
    for (const waiter of pending.values()) {
      waiter.reject(new Error(`Peer process exited early (${code}): ${stderrChunks.join('')}`));
    }
    pending.clear();
  });

  const call = <T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  };

  await call('start', { config });
  return {
    call,
    async close() {
      try {
        await call('stop', {});
      } catch {
        child.kill();
      } finally {
        rl.close();
        if (child.exitCode === null) {
          await new Promise<void>(resolve => {
            child.once('exit', () => resolve());
            child.kill();
          });
        }
      }
    },
  };
}

async function runWorkerMain(): Promise<void> {
  let node: Awaited<ReturnType<typeof createRealLoopbackHostNode>> | null = null;
  const rl = readline.createInterface({ input: process.stdin });
  const reply = (id: number, ok: boolean, payload: { result?: unknown; error?: string }) => {
    process.stdout.write(`${JSON.stringify({ rpc: true, id, ok, ...payload })}\n`);
  };
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let req: { id: number; method: string; params?: Record<string, any> };
    try {
      req = JSON.parse(trimmed);
    } catch {
      continue;
    }
    try {
      const p = req.params ?? {};
      switch (req.method) {
        case 'start': {
          node = await createRealLoopbackHostNode(p.config as RealLoopbackHostConfig);
          reply(req.id, true, {
            result: {
              deviceId: node.deviceId,
              projectDir: node.projectDir,
              acpProviderId: node.acpProviderId,
            },
          });
          break;
        }
        case 'enqueueUserTurn': {
          await node!.enqueueUserTurn(p.sessionId, p.text, p.clientId);
          reply(req.id, true, { result: { ok: true } });
          break;
        }
        case 'createIsolatedSchedule': {
          const created = await node!.createIsolatedSchedule({ name: p.name, prompt: p.prompt });
          reply(req.id, true, { result: created });
          break;
        }
        case 'setHoldNextScheduleRun': {
          node!.setHoldNextScheduleRun(Boolean(p.hold));
          reply(req.id, true, { result: { ok: true } });
          break;
        }
        case 'releaseAllScheduleGates': {
          node!.releaseAllScheduleGates();
          reply(req.id, true, { result: { ok: true } });
          break;
        }
        case 'setRemoteControlEnabled': {
          await node!.hostLink!.setEnabled(Boolean(p.enabled));
          reply(req.id, true, { result: { ok: true } });
          break;
        }
        case 'updatePeerOnline': {
          const target = node!.currentPeerViews.find(d => d.deviceId === p.deviceId);
          if (target) {
            target.online = Boolean(p.online);
            if (p.remoteControlEnabled !== undefined) target.remoteControlEnabled = Boolean(p.remoteControlEnabled);
          }
          reply(req.id, true, { result: { ok: true } });
          break;
        }
        case 'readDbState': {
          reply(req.id, true, { result: node!.readDbState() });
          break;
        }
        case 'stop': {
          await node?.close();
          node = null;
          reply(req.id, true, { result: { ok: true } });
          process.exit(0);
        }
        default:
          reply(req.id, false, { error: `Unknown method: ${req.method}` });
      }
    } catch (error) {
      reply(req.id, false, { error: error instanceof Error ? `${error.message}\n${error.stack}` : String(error) });
    }
  }
}

if (process.argv.includes('--worker')) {
  void runWorkerMain();
}
