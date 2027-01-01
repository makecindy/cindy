import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  LOCAL_AGENT_CLIENT,
  assertSendDispatched,
  toSessionDispatchOutcome,
  type Maker,
  type AgentEvent,
  type Session,
  type StartSessionOptions,
  type UserContentBlock,
  type UserMessage,
} from '@cindy/maker-core';
import { LocalAgentError, type LocalAgentOpen, type LocalAgentRuntime } from './server.js';
import { LOCAL_AGENT_ROUTE } from './catalog.js';
import { localAgentResumeId, readLocalAgentResumeId, type LocalAgentExecutionRoute, type LocalAgentRouteResolver } from './groupRoute.js';
import type { LocalAgentLoadTracker } from './load.js';
import {
  localAgentPermissionMode,
  localAgentVisibleSessionHost,
  registerLocalAgentVisibleRuntime,
} from './visibleSessions.js';
import { withSendToSessionLock } from '../maker-ipc/sendToSessionLock.js';
import {
  bindHostedSessionProvider,
  getSessionProvider,
} from '../maker-host/session-provider-store.js';
import { buildMessageSourceNote } from '@cindy/maker-shared/message-source';

const localClaudeSessions = new Map<string, Session>();

export function resolveLocalAgentClaudeSessionId(requestSessionId: string): string | null {
  if (!requestSessionId || requestSessionId === '<pending>') return null;
  for (const [id, session] of localClaudeSessions) {
    if (session.requestSessionId === requestSessionId && getSessionProvider(id)) return id;
  }
  return null;
}

const object = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
const string = (v: unknown) => (typeof v === 'string' ? v : '');

const ERROR_USAGE_GRACE_MS = 250;

export function createEventProjection(
  emit: (event: unknown) => void,
  mcpName = 'client',
  message = (_code: string, fallback: string) => fallback,
) {
  let textSeen = false;
  let ended = true;
  let usageReported = false;
  let usage = { input: 0, cached: 0, output: 0 };
  const addUsage = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    const u = object(value);
    const input = Number(u.inputTokens ?? u.promptTokens ?? u.input_tokens ?? 0);
    const cached = Number(u.cacheReadTokens ?? u.cachedTokens ?? u.cache_read_input_tokens ?? 0);
    const created = Number(
      u.cacheCreateTokens ?? u.cacheCreationTokens ?? u.cache_creation_input_tokens ?? 0,
    );
    const output = Number(u.outputTokens ?? u.completionTokens ?? u.output_tokens ?? 0);
    if ([input, cached, created, output].every((n) => Number.isSafeInteger(n) && n >= 0)) {
      usage.input += input + cached + created;
      usage.cached += cached;
      usage.output += output;
    }
  };
  const addEventUsage = (data: Record<string, unknown>) => {
    if (Array.isArray(data.usageSegments)) {
      for (const segment of data.usageSegments) addUsage(segment);
    } else addUsage(data.usage);
  };
  const reportUsage = () => {
    if (!usageReported) {
      usageReported = true;
      emit({ type: 'usage', data: { ...usage } });
    }
  };
  const ignoredTools = new Set<string>();
  const streamed = new Map<string, string>();
  let failure: string | undefined;
  let pendingError: string | undefined;
  let errorGrace: ReturnType<typeof setTimeout> | undefined;
  const settleError = () => {
    clearTimeout(errorGrace);
    const failed = pendingError;
    pendingError = undefined;
    if (failed === undefined || ended) return;
    ended = true;
    emit({ type: 'turn_end', data: { status: 'failed', message: failed } });
  };
  return {
    begin() {
      settleError();
      textSeen = false;
      failure = undefined;
      streamed.clear();
      ended = false;
      usageReported = false;
      usage = { input: 0, cached: 0, output: 0 };
      ignoredTools.clear();
    },
    accept(event: AgentEvent, terminal = true) {
      const d = object(event.data);
      if (event.turnScope === 'background' || event.agentMeta?.parentUuid) return;
      if (ended) {
        if (event.type === 'done' && !usageReported && d.usage) {
          addEventUsage(d);
          reportUsage();
        }
        return;
      }
      if (event.type === 'text') {
        const text = string(d.text),
          key = string(d.agentMessageId);
        if (d.isFinal !== true) {
          if (text) {
            streamed.set(key, (streamed.get(key) ?? '') + text);
            textSeen = true;
            emit({ type: 'text', data: text });
          }
        } else {
          const sent = streamed.get(key) ?? '';
          streamed.delete(key);
          if (text.length > sent.length && text.startsWith(sent)) {
            textSeen = true;
            emit({ type: 'text', data: text.slice(sent.length) });
          }
        }
      } else if (event.type === 'thinking') {
        if (d.stage !== 'final' && string(d.text)) emit({ type: 'thinking', data: d.text });
      } else if (event.type === 'tool_use') {
        const name = string(d.toolName ?? d.name),
          id = string(d.toolUseId ?? d.id);
        if (
          name.startsWith(`mcp__${mcpName}__`) ||
          name.startsWith(`mcp:${mcpName}:`) ||
          ['cindy_mcp_call_tool', 'cindy_mcp_list_tools'].includes(name)
        )
          ignoredTools.add(id);
        else if (id) emit({ type: 'tool_started', data: { id, name, arguments: d.input ?? {} } });
      } else if (event.type === 'tool_result_full') {
        const id = string(d.toolUseId ?? d.id);
        if (id && !ignoredTools.has(id))
          emit({
            type: 'tool_finished',
            data: { id, output: string(d.fullText ?? d.text), isError: d.isError === true },
          });
      } else if (
        event.type === 'error' &&
        (typeof d.isTerminal === 'boolean' ? d.isTerminal : d.willRetry !== true) &&
        !ended
      ) {
        const failed = string(d.message) || message('EXECUTION_FAILED', 'Cindy 执行未完成。');
        if (d.usage) {
          addEventUsage(d);
          reportUsage();
        } else if (pendingError === undefined) {
          pendingError = failed;
          errorGrace = setTimeout(settleError, ERROR_USAGE_GRACE_MS);
          errorGrace.unref?.();
          return;
        }
        ended = true;
        emit({ type: 'turn_end', data: { status: 'failed', message: failed } });
      } else if (event.type === 'done' && pendingError !== undefined) {
        addEventUsage(d);
        reportUsage();
        settleError();
      } else if (event.type === 'done' && !ended) {
        if (!textSeen && string(d.result)) emit({ type: 'text', data: d.result });
        addEventUsage(d);
        if (!terminal) {
          textSeen = false;
          streamed.clear();
          return;
        }
        reportUsage();
        ended = true;
        const interrupted = ['cancelled', 'aborted', 'interrupted'].includes(string(d.status));
        emit({
          type: 'turn_end',
          data: {
            status: interrupted
              ? 'interrupted'
              : failure !== undefined ||
                  d.is_error === true ||
                  d.status === 'error' ||
                  d.status === 'failed'
                ? 'failed'
                : 'completed',
            message: (!interrupted && failure) || string(d.error),
          },
        });
      }
    },
    failAtEnd(message: string) {
      if (!ended) failure ??= message;
    },
    fail(message: string, status: 'failed' | 'interrupted' = 'failed') {
      settleError();
      if (!ended) {
        ended = true;
        emit({ type: 'turn_end', data: { status, message } });
      }
    },
  };
}

export async function openLocalAgentRuntime(
  maker: Pick<Maker, 'startLocalAgentSession' | 'recyclePiRuntimeIfResourcesDrifted'>,
  directory: string,
  input: LocalAgentOpen,
  bridge: { url: string; token: string; emit(event: unknown): void },
  localize = (_code: string, fallback: string) => fallback,
  resolveRoute?: LocalAgentRouteResolver,
  trackLoad?: LocalAgentLoadTracker,
  visible?: import('./visibleSessions.js').LocalAgentVisibleSessionHost,
  assertRun?: () => void,
): Promise<LocalAgentRuntime> {
  let resumeBinding: ReturnType<typeof readLocalAgentResumeId>;
  try { resumeBinding = input.ephemeral ? {} : readLocalAgentResumeId(input.resume); }
  catch { throw new LocalAgentError('RESUME_UNAVAILABLE', 'Cindy 原会话无法恢复，请在调用应用中开始新的任务。'); }
  let instructions = input.instructions;
  let effort = input.effort;
  const visibleHost = input.visibleSession
    ? visible ?? localAgentVisibleSessionHost(maker as Maker)
    : undefined;
  if (input.visibleSession && !visibleHost)
    throw new LocalAgentError('SESSION_UNAVAILABLE', 'Cindy 任务入口尚未就绪。');
  const sessionId = visibleHost ? randomUUID() : `local-agent-${randomUUID()}`;
  const source = input.visibleSession
    ? { pluginId: `local-app:${input.visibleSession.clientId}`, name: input.visibleSession.title }
    : undefined;
  const wireMessage = (message: UserMessage): UserMessage => {
    if (!source) return message;
    const note = buildMessageSourceNote({ kind: 'plugin', ...source })!;
    return {
      ...message,
      content: [
        ...(typeof message.content === 'string'
          ? [{ type: 'text' as const, text: message.content }]
          : message.content),
        { type: 'text', text: note },
      ],
    };
  };
  let handle!: Session;
  let notifyLoad = () => {};
  let closed = false,
    busy = false,
    preparing = false,
    resumed = false;
  let closing: Promise<void> | undefined;
  let instructionsVersion = 0,
    appliedInstructions = 0;
  let epoch = 0,
    turn = 0;
  const images = new WeakMap<object, Buffer>();
  const assertCurrent = (expected: number) => {
    assertRun?.();
    if (closed) throw new LocalAgentError('SESSION_UNAVAILABLE', 'Cindy 会话已关闭。');
    if (epoch !== expected)
      throw new LocalAgentError('INTERRUPTED', '本次发送已停止，未继续提交消息。');
  };
  const applicationDirectory = path.join(directory, 'clients', input.isolationKey);
  await fs.mkdir(applicationDirectory, { recursive: true, mode: 0o700 });
  const temporary = await fs.mkdtemp(path.join(applicationDirectory, 'input-'));
  const removeTemporary = () => fs.rm(temporary, { recursive: true, force: true, maxRetries: 3 });
  const projection = createEventProjection(bridge.emit, input.mcpName, localize);
  let selectedRoute: Promise<LocalAgentExecutionRoute> | undefined;
  let executionRoute: LocalAgentExecutionRoute;
  const remoteFailure = (error: unknown): never => {
    const code = error instanceof Error ? /^\[(REMOTE_AGENT_PEER_TOO_OLD|REMOTE_AGENT_SHARE_PAUSED|REMOTE_AGENT_SHARE_REMOVED|REMOTE_AGENT_SHARE_UNAVAILABLE|REMOTE_AGENT_SHARE_LEGACY_DISABLED|REMOTE_AGENT_PROVIDER_NOT_ALLOWED|REMOTE_AGENT_UNAVAILABLE)\]/.exec(error.message)?.[1] : undefined;
    if (code) throw new LocalAgentError(code, localize(code, '远程供应商暂不可用，请在 Cindy 中检查连接或更新远端版本。'));
    throw error;
  };
  const locked = <T>(task: () => Promise<T>) =>
    visibleHost || input.ephemeral ? withSendToSessionLock(sessionId, task) : task();
  let unregisterVisibleRuntime: (() => void) | undefined;
  const close = (sendLockHeld = false): Promise<void> => {
    closed = true;
    ++epoch;
    busy = false;
    const finish = () => {
      if (closing) return closing;
      closing = (async () => {
        if (handle) {
          if (visibleHost) await visibleHost.close(sessionId, handle);
          else if (handle.getStatus() !== 'closed') await handle.close({ reason: 'account-boundary' });
        }
        unregisterVisibleRuntime?.();
        if (input.ephemeral) await removeTemporary();
        else await removeTemporary().catch(() => {});
      })().catch((error) => {
        closing = undefined;
        throw error;
      });
      return closing;
    };
    return sendLockHeld ? finish() : locked(finish);
  };
  const startUnlocked = async (resume?: string, expected = epoch) => {
    assertCurrent(expected);
    const initialRoute: LocalAgentExecutionRoute = {
      providerId: input.model[LOCAL_AGENT_ROUTE]?.providerId ?? input.model.provider,
      agentDeviceId: input.model[LOCAL_AGENT_ROUTE]?.deviceId,
    };
    const route = await (selectedRoute ??= resumeBinding.native
      ? Promise.resolve(resumeBinding.route ?? initialRoute)
      : resolveRoute
        ? resolveRoute({ ...initialRoute, sessionId, agentKind: input.model.engine, model: input.model.model })
        : Promise.resolve(initialRoute)).catch(remoteFailure);
    assertCurrent(expected);
    executionRoute = route;
    const temporaryStorage = input.ephemeral && !visibleHost && !route.agentDeviceId;
    const opts: StartSessionOptions = {
      sessionId,
      workingDir: input.cwd,
      providerId: route.providerId,
      model: input.model.model,
      effort: effort as StartSessionOptions['effort'],
      userPrompt: instructions,
      consumesStartupUserPrompt: false,
      makerMemoryEnabled: false,
      permissionMode: localAgentPermissionMode,
      resumeSessionId: resume,
      [LOCAL_AGENT_CLIENT]: {
        ...(route.agentDeviceId ? { agentDeviceId: route.agentDeviceId } : {}),
        ...(route.groupAssigned ? { groupAssigned: true } : {}),
        url: bridge.url,
        token: bridge.token,
        hostToolsOnly: input.access === 'none',
        mcpName: input.mcpName,
        ...(input.legacyRuntime && !input.model[LOCAL_AGENT_ROUTE] && !temporaryStorage
          ? {}
          : { storageDirectory: path.join(temporaryStorage ? temporary : applicationDirectory, input.model.engine) }),
      },
      onInvalidResumeSession: async () => {
        resumed = false;
        return false;
      },
    };
    resumed = Boolean(resume);
    const isClaude = input.model.engine === 'claude-code';
    const providerBinding = !visibleHost && !route.agentDeviceId && (isClaude || input.model.engine === 'codex')
      ? bindHostedSessionProvider(sessionId, route.providerId)
      : undefined;
    let next: Session;
    try {
      next = visibleHost
        ? await visibleHost.open({
            ...opts,
            agentDeviceId: route.agentDeviceId,
            id: sessionId,
            agentKind: input.model.engine,
            title: input.visibleSession!.title,
            workspaceKind: 'dialogue',
          })
        : await maker.startLocalAgentSession(input.model.engine, opts);
    } catch (error) {
      providerBinding?.release();
      return remoteFailure(error);
    }
    if (providerBinding) {
      const release = () => {
        if (localClaudeSessions.get(sessionId) === next) localClaudeSessions.delete(sessionId);
        providerBinding.release();
      };
      if (isClaude) localClaudeSessions.set(sessionId, next);
      if (next.getStatus() === 'closed') release();
      else next.onStatusChange((status) => { if (status === 'closed') release(); });
    }
    handle = next;
    try {
      assertCurrent(expected);
    } catch (error) {
      await next.close({ reason: 'account-boundary' });
      throw error;
    }
    if (resume && !resumed) {
      await next.close();
      throw new LocalAgentError(
        'RESUME_UNAVAILABLE',
        'Cindy 原会话已不存在，请在调用应用中开始新的任务。未重放旧消息。',
      );
    }
    notifyLoad = trackLoad?.(sessionId, route, next) ?? (() => {});
    next.setInteractionListener(async (request) => {
      if (request.kind === 'permission') {
        try {
          if (handle !== next || closed) throw new Error('Inactive session');
          assertRun?.();
        } catch {
          return { kind: 'permission', behavior: 'deny', reason: 'host_interaction_unavailable' };
        }
        if (typeof request.metadata?.hostOwnedConfirmation === 'string') {
          const message = request.metadata.hostOwnedConfirmation === 'shared_provider_credential'
            ? '分享供应商的凭据访问需要本人确认，当前应用无法接收。'
            : '高风险本机操作需要本人确认，当前应用无法接收。';
          projection.failAtEnd(localize('INTERACTION_UNAVAILABLE', message));
          return { kind: 'permission', behavior: 'deny', reason: 'host_interaction_unavailable' };
        }
        const hostTool = input.tools.some((tool) =>
          [`mcp__${input.mcpName}__${tool.name}`, `mcp:${input.mcpName}:${tool.name}`].includes(
            request.toolName,
          ),
        );
        return {
          kind: 'permission',
          behavior: input.access === 'full' || hostTool ? 'allow' : 'deny',
          reason: 'The authorized client controls this session tool surface.',
        };
      }
      projection.failAtEnd(
        localize('INTERACTION_UNAVAILABLE', 'Cindy 引擎需要交互确认，当前应用无法接收。'),
      );
      if (request.kind === 'ask_user_question')
        return { kind: 'ask_user_question', answers: {}, dismissed: true };
      return {
        kind: 'plan_review',
        behavior: 'deny',
        dismissed: true,
        reason: 'host_interaction_unavailable',
      };
    });
    const unsubscribe = next.onEvent((event) => {
      if (handle !== next || closed) return;
      const claimed =
        event.type === 'done' && next.beginTurnContinuationWait(event.turnContinuationId) !== null;
      projection.accept(event, !claimed);
      if (!preparing && !claimed && next.getObservedCurrentTurnTerminal().kind !== 'none') {
        busy = false;
        releaseInputs();
      }
    });
    next.onStatusChange((status) => {
      if (status === 'closed') unsubscribe();
      if (!closed && handle === next && !preparing && (status === 'closed' || status === 'error')) {
        busy = false;
        projection.fail(localize('SESSION_UNAVAILABLE', 'Cindy 执行连接已结束。'));
      }
    });
    return next;
  };
  const start = (resume?: string, expected = epoch) => locked(() => startUnlocked(resume, expected));
  if (visibleHost) {
    unregisterVisibleRuntime = registerLocalAgentVisibleRuntime(
      sessionId, input.access === 'full' ? 'native' : 'client-only', close, visibleHost.released,
    );
  }
  try {
    handle = await start(resumeBinding.native);
  } catch (error) {
    if (handle) await close();
    else {
      unregisterVisibleRuntime?.();
      await removeTemporary();
    }
    throw error;
  }
  const discard = async (content: UserMessage) => {
    if (Array.isArray(content.content))
      await Promise.all(
        content.content.map((block) =>
          block.type === 'image' ? fs.rm(block.path, { force: true }) : undefined,
        ),
      ).catch(() => {});
  };
  let turnInputs: UserMessage[] = [];
  const releaseInputs = () => {
    for (const content of turnInputs.splice(0)) void discard(content);
  };
  const message = async (params: Record<string, unknown>): Promise<UserMessage> => {
    if (!Array.isArray(params.parts) || !params.parts.length || params.parts.length > 64)
      throw new LocalAgentError('INVALID_INPUT', '消息内容无效。');
    const blocks: UserContentBlock[] = [];
    try {
      await collect(params.parts, blocks);
    } catch (error) {
      await discard({ type: 'user', content: blocks });
      throw error;
    }
    return { type: 'user', content: blocks };
  };
  const collect = async (parts: unknown[], blocks: UserContentBlock[]) => {
    for (const raw of parts) {
      const part = object(raw);
      if (part.type === 'text' && typeof part.text === 'string') {
        blocks.push({
          type: 'text',
          text: input.access === 'none' && part.text.startsWith('/') ? ` ${part.text}` : part.text,
        });
      } else if (
        part.type === 'image' &&
        input.model.images &&
        typeof part.data === 'string' &&
        ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(string(part.mimeType))
      ) {
        const bytes = Buffer.from(part.data, 'base64');
        if (!bytes.length || bytes.length > 10 * 1024 * 1024)
          throw new LocalAgentError('INVALID_IMAGE', '图片超过接入限制。');
        const file = path.join(
          temporary,
          randomUUID() +
            ({
              'image/png': '.png',
              'image/jpeg': '.jpg',
              'image/webp': '.webp',
              'image/gif': '.gif',
            }[string(part.mimeType)] ?? ''),
        );
        blocks.push({
          type: 'image',
          path: file,
          mimeType: string(part.mimeType),
          pathOrigin: 'desktop-host',
        });
        if (visible) images.set(blocks[blocks.length - 1], bytes);
        await fs.writeFile(file, bytes, { mode: 0o600 });
      } else throw new LocalAgentError('INVALID_INPUT', '所选 Cindy 模型不支持这类输入。');
    }
  };
  return {
    ...(visibleHost ? { visibleSessionId: sessionId } : {}),
    get id() {
      return localAgentResumeId(handle.sdkSessionId, executionRoute);
    },
    get resumed() {
      return resumed;
    },
    async call(method, params) {
      if (closed) throw new LocalAgentError('SESSION_UNAVAILABLE', 'Cindy 会话已关闭。');
      assertRun?.();
      if (method === 'interrupt') {
        const interrupted = ++epoch;
        busy = true;
        try {
          await handle.abort();
        } finally {
          notifyLoad();
          if (epoch === interrupted) {
            busy = false;
            preparing = false;
          }
        }
        return {};
      }
      if (method === 'instructions') {
        instructions = typeof params.instructions === 'string' ? params.instructions : undefined;
        instructionsVersion += 1;
        return {};
      }
      if (method !== 'send' && method !== 'steer')
        throw new LocalAgentError('METHOD_UNSUPPORTED', '不支持此会话操作。');
      if (params.model !== undefined && params.model !== input.model.id)
        throw new LocalAgentError('MODEL_CHANGED', '模型已更改，请在新会话边界重新连接。');
      if (params.effort !== undefined && !input.model.efforts.includes(string(params.effort)))
        throw new LocalAgentError('INVALID_EFFORT', '思考力度不可用。');
      if (method === 'steer') {
        const current = epoch;
        if (!busy || preparing)
          throw new LocalAgentError('NOT_RUNNING', '当前没有正在运行的回答。');
        const content = await message(params);
        try {
          assertCurrent(current);
          if (!busy) throw new LocalAgentError('NOT_RUNNING', '当前没有正在运行的回答。');
          await handle.steer(wireMessage(content), visibleHost ? {
            beforeProviderStart: () =>
              visibleHost.persistInput(
                sessionId,
                content,
                randomUUID(),
                () => assertCurrent(current),
                source!,
                block => images.get(block),
              ),
          } : undefined);
          turnInputs.push(content);
        } catch (error) {
          await discard(content);
          throw error;
        }
        return {};
      }
      if (busy) throw new LocalAgentError('BUSY', '当前回答尚未结束。');
      const current = ++epoch;
      busy = true;
      preparing = true;
      let content: UserMessage | undefined;
      try {
        content = await message(params);
        assertCurrent(current);
        if (appliedInstructions !== instructionsVersion) {
          const previous = handle;
          await previous.close();
          assertCurrent(current);
          const applying = instructionsVersion;
          handle = await start(previous.sdkSessionId, current);
          appliedInstructions = applying;
        }
        if (handle.hasRecyclableProjectResourceDrift()) {
          const previous = handle;
          let rebuild = false;
          if (visibleHost) {
            try {
              rebuild = await maker.recyclePiRuntimeIfResourcesDrifted(previous);
            } catch {
              rebuild = previous.getStatus() !== 'active';
            }
          } else {
            await previous.close();
            rebuild = true;
          }
          if (rebuild) {
            assertCurrent(current);
            handle = await start(previous.sdkSessionId, current);
          }
        }
        if (params.effort !== undefined) {
          await handle.setEffort(params.effort as Parameters<Session['setEffort']>[0]);
          effort = string(params.effort);
        }
        assertCurrent(current);
        preparing = false;
        const generation = ++turn;
        projection.begin();
        const sending = content;
        releaseInputs();
        turnInputs.push(sending);
        void (async () => {
          try {
            const target = handle;
            const send = async (beforeProviderStart?: () => Promise<void>) => {
              const outcome = await target.send(wireMessage(sending), visibleHost ? {
                beforeProviderStart,
                onAccepted: (signal) =>
                  visibleHost.persistInput(
                    sessionId,
                    sending,
                    randomUUID(),
                    () => {
                      assertCurrent(current);
                      signal?.throwIfAborted();
                    },
                    source!,
                    block => images.get(block),
                  ),
              } : undefined);
              if (!toSessionDispatchOutcome(outcome, 'local-agent/send').dispatched) await discard(sending);
              return outcome;
            };
            const result = visibleHost?.dispatch ? await visibleHost.dispatch(target, beforeStart => {
              assertCurrent(current);
              return send(beforeStart);
            }) : await send();
            assertSendDispatched(result, 'local-agent/send');
          } finally {
            notifyLoad();
          }
        })().catch(() => {
          if (closed || turn !== generation) return;
          if (epoch === current) {
            busy = false;
            projection.fail(localize('EXECUTION_FAILED', 'Cindy 未能完成本次发送。'));
          } else {
            projection.fail('', 'interrupted');
          }
        });
        notifyLoad();
        return {};
      } catch (error) {
        if (epoch === current) {
          busy = false;
          preparing = false;
        }
        if (content) await discard(content);
        throw error;
      }
    },
    close: () => close(),
  };
}
