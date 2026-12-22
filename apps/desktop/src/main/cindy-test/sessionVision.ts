import { getMaker } from '../maker-host/index.js';
import * as groups from '../provider-group/runtime.js';
import { getSelfDeviceId } from '../device-link/index.js';
import { randomInt, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { LOCAL_AGENT_ROUTE } from '../local-agent/catalog.js';
import { createLocalAgentGroupRouteResolver } from '../local-agent/groupRoute.js';
import { openLocalAgentRuntime } from '../local-agent/runtime.js';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import type { CatalogModelPinRoute } from '../../shared/catalogModelPin.js';
import { isTerraStreamRoute } from '../../shared/cindyTest.js';
import { validGamepadMove, validTrackingTarget } from './stepSession.js';
import { createTerraFrames, type ObserveFrame } from './terraFrames.js';

export async function sessionVision(
  route: CatalogModelPinRoute,
  prompt: string,
  frame: Buffer,
  parent: AbortSignal,
  current: () => boolean,
) {
  const run = createSessionVision(route, parent, current);
  try {
    return await run.invoke(prompt, frame, parent);
  } finally {
    await run.close();
  }
}

const frameTool = {
  name: 'request_frame',
  description: '请求当前测试窗口的最新画面。只读，不执行任何输入操作。',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
};

const stepTool = {
  name: 'submit_step',
  description: '对最新截图提出一次可逆点击。等待本次调用完成并收到下一张图后再提议。结束时直接返回验收或停止结果。',
  parameters: {
    type: 'object', additionalProperties: false,
    required: ['action', 'x', 'y', 'label', 'observation', 'risk', 'frameId'],
    properties: {
      action: { type: 'string', enum: ['click'] },
      x: { type: 'integer', minimum: 0 },
      y: { type: 'integer', minimum: 0 },
      risk: { type: 'string', enum: ['routine'] },
      label: { type: 'string', minLength: 1, maxLength: 1000 },
      observation: { type: 'string', minLength: 1, maxLength: 1000 },
      frameId: { type: 'string', pattern: '^[0-9]{8}$' },
    },
  },
};

const gamepadTool = {
  name: 'submit_step',
  description: '对最新画面提出一次手柄左摇杆移动，正 x 向右、正 y 向前。收到下一张图后再提议。结束时直接返回验收或停止结果。',
  parameters: {
    type: 'object', additionalProperties: false,
    required: ['action', 'x', 'y', 'ms', 'label', 'observation', 'risk', 'frameId'],
    properties: {
      ...stepTool.parameters.properties,
      action: { type: 'string', enum: ['move'] },
      x: { type: 'integer', minimum: -100, maximum: 100 },
      y: { type: 'integer', minimum: -100, maximum: 100 },
      ms: { type: 'integer', minimum: 100, maximum: 1800 },
    },
  },
};

const coordinate = { type: 'integer', minimum: 0, maximum: 1000 };
const { label, observation, risk, frameId } = stepTool.parameters.properties;
const targetTool = {
  name: 'submit_step',
  description: '仅首帧可标注一次安全直达的静态目标和角色脚底中心。按主图宽高的千分比标注，排除底部校验条。下张图只读验收。',
  parameters: {
    type: 'object', additionalProperties: false,
    required: ['action', 'left', 'top', 'right', 'bottom', 'footX', 'footY', 'label', 'observation', 'risk', 'frameId'],
    properties: {
      action: { type: 'string', enum: ['target'] },
      left: coordinate, top: coordinate, right: coordinate, bottom: coordinate,
      footX: coordinate, footY: coordinate, label, observation, risk, frameId,
    },
  },
};

type ProposalTool = typeof stepTool | typeof gamepadTool | typeof targetTool;

function validStep(value: Record<string, unknown>, tool: ProposalTool) {
  const fields = tool.parameters.required;
  return Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key)) &&
    value.risk === 'routine' &&
    (tool === targetTool ? validTrackingTarget(value) : tool === gamepadTool ? validGamepadMove(value) : value.action === 'click' &&
      [value.x, value.y].every(n => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)) &&
    [value.label, value.observation].every(s => typeof s === 'string' && s.trim() && s.length <= 1000) &&
    typeof value.frameId === 'string' && /^\d{8}$/.test(value.frameId);
}

type Request = (args: unknown) => Promise<void>;
type PendingStep = { phase: 'waiting' | 'sending' | 'delivered' };
type FrameChannel = { tool: typeof frameTool | ProposalTool; targetSent?: boolean; request?: Request };

function visionServer(token: string, channel?: FrameChannel) {
  return createServer(async (req, res) => {
    if (
      req.method !== 'POST' ||
      req.url !== '/mcp' ||
      req.headers.authorization !== 'Bearer ' + token
    ) {
      res.writeHead(403).end();
      return;
    }
    const request = channel?.request;
    try {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 65536) throw Error();
      }
      const { id, method, params } = JSON.parse(body);
      if (id === undefined) {
        res.writeHead(202).end();
        return;
      }
      let result: unknown;
      if (method === 'initialize') {
        result = {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'cindy-test', version: '1' },
        };
      } else if (method === 'tools/list') {
        result = {
          tools: channel ? [{
            name: channel.tool.name,
            description: channel.tool.description,
            inputSchema: channel.tool.parameters,
            annotations: { readOnlyHint: channel.tool === frameTool, destructiveHint: false, openWorldHint: false },
          }] : [],
        };
      } else if (method === 'tools/call' && channel) {
        const args = params?.arguments === undefined ? {} : params.arguments;
        const valid = params?.name === channel.tool.name && args && typeof args === 'object' &&
          !Array.isArray(args) && (channel.tool === frameTool ? Object.keys(args).length === 0 : !channel.targetSent && validStep(args, channel.tool as ProposalTool));
        let delivered = false;
        if (valid && request && request === channel.request) {
          try {
            if (channel.tool === targetTool) channel.targetSent = true;
            await request(args);
            delivered = request === channel.request;
          } catch {
            delivered = false;
          }
        }
        result = {
          isError: !delivered,
          content: [{ type: 'text', text: delivered ? '已发送最新画面，请根据新图判断。' : '无法更新画面，请停止。' }],
        };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          ...(result ? { result } : { error: { code: -32601, message: 'Unsupported' } }),
        }),
      );
    } catch {
      res.writeHead(400).end();
    }
  });
}

const trackingOpenDelays = [500, 1500];
const capacityDelays = [2000, 5000, 12000, 20000];
const retryableOpenCodes = new Set([
  'REMOTE_AGENT_LINK_BUSY', 'REMOTE_AGENT_TIMEOUT', 'REMOTE_AGENT_BUSY',
  'PEER_RESET', 'LINK_TIMEOUT', 'LINK_CLOSED', 'LINK_NOT_OPEN', 'BACKPRESSURE',
  'AGENT_NET_SOCKET_CLOSED', 'AGENT_NET_SESSION_CLOSED', 'AGENT_NET_TRANSPORT_BACKPRESSURE',
  'NATIVE_CONNECTION_CLOSED', 'NATIVE_CONNECT_TIMEOUT', 'NATIVE_TRANSPORT_BACKPRESSURE',
  'ECONNRESET', 'ETIMEDOUT', 'INVOKE_TIMEOUT',
]);

function openFailureCode(error: unknown) {
  if (!(error instanceof Error) || error.name === 'AbortError') return;
  const code = 'code' in error ? error.code : undefined;
  const prefix = /^\[([A-Z_]+)\]/.exec(error.message)?.[1];
  if (prefix && !retryableOpenCodes.has(prefix)) return;
  const reason = typeof code === 'string' && code !== 'IPC_ERROR' ? code : prefix;
  if (!reason || !retryableOpenCodes.has(reason)) return;
  return reason;
}

function trackingOpenDelay(error: unknown, attempt: number) {
  const reason = openFailureCode(error);
  if (!reason) return;
  if (reason !== 'REMOTE_AGENT_BUSY') return trackingOpenDelays[attempt];
  const delayMs = capacityDelays[attempt];
  if (delayMs !== undefined) return delayMs + randomInt(0, 301);
}

function trackingDone(raw: string) {
  try {
    const result = JSON.parse(raw);
    return result?.action === 'done' && Object.keys(result).length === 3 &&
      typeof result.frameId === 'string' && /^\d{8}$/.test(result.frameId) &&
      typeof result.observation === 'string' && result.observation.length <= 1000 && !!result.observation.trim();
  } catch {
    return false;
  }
}

export function createSessionVision(
  route: CatalogModelPinRoute,
  parent: AbortSignal,
  current: () => boolean,
  gamepad = false,
  tracking = false,
  trackingEffort?: 'low',
) {
  if (typeof tracking !== 'boolean' || (tracking && !gamepad)) throw Error('CINDY_TEST_VISION_FAILED');
  const proposalTool = tracking ? targetTool : gamepad ? gamepadTool : stepTool;
  const { agentDeviceId: deviceId, providerId, agentKind, model } = route;
  const terra = isTerraStreamRoute(route) ? createTerraFrames(current) : undefined;
  const shutdown = new AbortController();
  const lifetime = AbortSignal.any([parent, shutdown.signal]);
  let runtime: Awaited<ReturnType<typeof openLocalAgentRuntime>> | undefined;
  let preparing: Promise<boolean> | undefined;
  let capacityExceeded = false;
  let server: ReturnType<typeof visionServer> | undefined;
  let channel: FrameChannel | undefined;
  let receive: ((event: unknown) => void) | undefined;
  let closing: Promise<void> | undefined;
  let busy = false;
  let trackingCompleted = false;
  let submitted = false;
  let pendingStep: PendingStep | undefined;

  function check(signal = lifetime) {
    signal.throwIfAborted();
    if (!current()) throw Error('SESSION_CHANGED');
  }

  function release() {
    receive = undefined;
    pendingStep = undefined;
    if (channel) channel.request = undefined;
    channel = undefined;
    server?.close();
    server?.closeAllConnections();
    server = undefined;
    const prior = runtime;
    runtime = undefined;
    return prior?.close() ?? Promise.resolve();
  }

  function close() {
    if (!closing) {
      parent.removeEventListener('abort', onAbort);
      shutdown.abort();
      closing = release();
    }
    return closing;
  }
  function onAbort() {
    void close().catch(() => undefined);
  }
  parent.addEventListener('abort', onAbort, { once: true });

  async function openOnce(signal: AbortSignal, tool?: FrameChannel['tool']) {
    check(signal);
    if (!deviceId) throw Error('CINDY_TEST_VISION_UNAVAILABLE');
    const directory = ownerScopedUserDataPath('cindy-test', 'vision');
    await mkdir(directory, { recursive: true });
    check(signal);
    const token = randomUUID();
    channel = tool ? { tool } : undefined;
    const instance = visionServer(token, channel);
    server = instance;
    instance.listen(0, '127.0.0.1');
    await once(instance, 'listening', { signal });
    const address = instance.address();
    if (!address || typeof address === 'string') throw Error();
    check(signal);
    const opened = await openLocalAgentRuntime(
      getMaker(),
      directory,
      {
        isolationKey: 'cindy-test',
        mcpName: 'client',
        legacyRuntime: false,
        cwd: directory,
        access: 'none',
        tools: tool ? [tool] : [],
        ephemeral: true,
        ...(tool === targetTool && trackingEffort === 'low' ? { effort: trackingEffort } : {}),
        model: {
          id: model,
          label: model,
          provider: providerId,
          engine: agentKind,
          model,
          images: true,
          efforts: tool === targetTool && trackingEffort === 'low' ? [trackingEffort] : [],
          isDefault: false,
          [LOCAL_AGENT_ROUTE]: { deviceId, providerId },
        },
      },
      {
        url: 'http://127.0.0.1:' + address.port + '/mcp',
        token,
        emit: (event) => { if (instance === server) receive?.(event); },
      },
      undefined,
      createLocalAgentGroupRouteResolver({
        remote: groups.getProviderGroupRemoteClient(),
        local: groups.getProviderGroupRouter(),
        localDeviceId: getSelfDeviceId,
        assertCurrent: () => check(),
      }),
      groups.getProviderGroupApplicationLoad().track,
    );
    try {
      check(signal);
    } catch (error) {
      await opened.close();
      throw error;
    }
    runtime = opened;
    return opened;
  }

  async function open(signal: AbortSignal, tool?: FrameChannel['tool']) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await openOnce(signal, tool);
      } catch (error) {
        check(signal);
        if (tool !== targetTool || submitted) throw error;
        const wait = trackingOpenDelay(error, attempt);
        if (wait === undefined) {
          capacityExceeded = openFailureCode(error) === 'REMOTE_AGENT_BUSY';
          throw error;
        }
        await release();
        check(signal);
        await delay(wait, undefined, { signal });
      }
    }
  }

  function resetTracking() {
    if (!trackingCompleted || busy || !runtime || pendingStep || preparing || receive || lifetime.aborted ||
        channel?.tool !== targetTool || !channel.targetSent || channel.request || !current()) return false;
    trackingCompleted = false;
    channel.targetSent = false;
    return true;
  }

  function prepareTracking() {
    if (!tracking || !terra || lifetime.aborted || busy || preparing || runtime || !current()) return;
    preparing = open(lifetime, proposalTool).then(
      () => true,
      async () => {
        await release().catch(() => undefined);
        return false;
      },
    );
  }

  async function invoke(
    prompt: string,
    frame: Buffer,
    cancel: AbortSignal,
    previousPreview?: Buffer,
    observe?: ObserveFrame,
    onStep?: Request,
  ) {
    if (busy) throw Error('CINDY_TEST_VISION_BUSY');
    busy = true;
    const signal = AbortSignal.any([lifetime, cancel, AbortSignal.timeout(onStep ? 600_000 : 90_000)]);
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
    });
    signal.addEventListener('abort', abort, { once: true });
    let completed = false;
    let update: Awaited<ReturnType<ReturnType<typeof createTerraFrames>['begin']>> | undefined;
    try {
      check(signal);
      if (onStep && (!terra || observe)) throw Error('CINDY_TEST_VISION_FAILED');
      if (tracking && (!onStep || channel?.targetSent)) throw Error('CINDY_TEST_VISION_FAILED');
      const tool = onStep ? proposalTool : terra && observe ? frameTool : undefined;
      if (preparing) {
        const ready = await Promise.race([preparing, cancelled]);
        check(signal);
        if (!ready || !runtime || tool !== proposalTool) throw Error('CINDY_TEST_VISION_FAILED');
        preparing = undefined;
      }
      if (runtime && tool !== channel?.tool) {
        await Promise.race([release(), cancelled]);
        check(signal);
      }
      const active = runtime ?? (await Promise.race([open(signal, tool), cancelled]));
      check(signal);
      if (terra && observe) {
        update = await terra.begin(frame, signal, async (text, data) => {
          check(signal);
          await active.call('steer', {
            parts: [
              { type: 'text', text },
              { type: 'image', mimeType: 'image/jpeg', data: data.toString('base64') },
            ],
          });
        }, observe, 'requested');
        check(signal);
      }
      let text = '';
      let delivered = false;
      const answer = new Promise<string>((resolve) => {
        receive = (raw) => {
          const event = raw as { type: string; data: unknown };
          if (event.type === 'text' && typeof event.data === 'string') {
            text += event.data;
            if (text.length > 8192) {
              receive = undefined;
              resolve('');
            }
          }
          if (event.type === 'turn_end') {
            if (channel) channel.request = undefined;
            update?.seal();
            receive = undefined;
            resolve(!pendingStep && (event.data as { status?: string })?.status === 'completed' ? text.trim() : '');
          }
        };
      });
      if (update && channel) {
        update.start();
        channel.request = update.refresh;
      } else if (onStep && channel) {
        const turn = channel;
        const request: Request = async args => {
          check(signal);
          if (pendingStep || turn.request !== request || active !== runtime)
            throw Error('CINDY_TEST_VISION_FAILED');
          const step: PendingStep = { phase: 'waiting' };
          pendingStep = step;
          try {
            await onStep(args);
            check(signal);
            if (step.phase !== 'delivered' || pendingStep !== step || turn.request !== request)
              throw Error('CINDY_TEST_VISION_FAILED');
            text = '';
            delivered = true;
          } finally {
            if (step === pendingStep) pendingStep = undefined;
          }
        };
        turn.request = request;
      }
      const instruction = update
        ? prompt.replace(/^你是黑盒测试员。仅返回严格 JSON，无代码块、额外字段或工具调用。/,
            '你是黑盒测试员。最终只返回严格 JSON，无代码块和额外字段。') + '\n' + update.instruction
        : prompt;
      submitted = true;
      await Promise.race([
        cancelled,
        active.call('send', {
          parts: [
            { type: 'text', text: instruction },
            ...(previousPreview
              ? [
                  { type: 'text', text: '上一帧缩略图仅供判断画面变化。' },
                  {
                    type: 'image',
                    mimeType: 'image/jpeg',
                    data: previousPreview.toString('base64'),
                  },
                  { type: 'text', text: '以下是当前画面。只按当前画面判断操作、坐标与验收结果。' },
                ]
              : []),
            {
              type: 'image',
              mimeType: frame[0] === 255 ? 'image/jpeg' : 'image/png',
              data: frame.toString('base64'),
            },
          ],
        }),
      ]);
      const reply = await Promise.race([cancelled, answer]);
      check(signal);
      if (!reply || reply.length > 8192) throw Error();
      const response = update ? await Promise.race([cancelled, update.finish(reply)]) : reply;
      completed = true;
      trackingCompleted = tracking && delivered && trackingDone(response);
      return response;
    } catch (error) {
      check(signal);
      if (capacityExceeded && !submitted) throw Error('CINDY_TEST_TERRA_BUSY');
      if (error instanceof Error && error.message === 'CINDY_TEST_TERRA_STALE') {
        completed = true;
        throw error;
      }
      throw Error('CINDY_TEST_VISION_FAILED');
    } finally {
      if (channel) channel.request = undefined;
      update?.seal();
      signal.removeEventListener('abort', abort);
      receive = undefined;
      busy = false;
      if (!completed) await close();
    }
  }
  async function steer(text: string, image: Buffer, signal: AbortSignal) {
    const available = AbortSignal.any([lifetime, signal]);
    check(available);
    const step = pendingStep;
    const active = runtime;
    if (!step || step.phase !== 'waiting' || !active || channel?.tool !== proposalTool || !channel.request)
      throw Error('CINDY_TEST_VISION_FAILED');
    step.phase = 'sending';
    const stopped = Promise.withResolvers<never>();
    const abort = () => stopped.reject(available.reason);
    available.addEventListener('abort', abort, { once: true });
    try {
      await Promise.race([stopped.promise, active.call('steer', { parts: [
        { type: 'text', text },
        { type: 'image', mimeType: image[0] === 255 ? 'image/jpeg' : 'image/png', data: image.toString('base64') },
      ] })]);
      check(available);
    } finally {
      available.removeEventListener('abort', abort);
    }
    if (pendingStep !== step || runtime !== active || !channel?.request) throw Error('CINDY_TEST_VISION_FAILED');
    step.phase = 'delivered';
  }

  return {
    invoke, close, signal: lifetime, terra, steer, prepareTracking, resetTracking,
    start: (text: string, image: Buffer, signal: AbortSignal, onStep: Request) =>
      invoke(text, image, signal, undefined, undefined, onStep),
  };
}
