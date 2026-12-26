import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  CC_MGR_BUNDLE_VERSION,
  METHODS,
  NDJSONDecoder,
  PROTOCOL_VERSION,
  SERVER_METHODS,
  encodeMessage,
  type ApprovalRequestParams,
  type ApprovalRequestResult,
  type QueryToolGuard,
  type RpcMessage,
} from '@cindy/maker-cc-manager';
import type { ExecStreamHandle, RemoteHost } from '@cindy/maker-remote-ssh';
import { SessionRegistry } from '../../../../../../packages/maker-cc-manager/src/session-registry.js';

vi.mock('../ccDaemonCore.js', () => ({
  ensureCcDaemon: vi.fn(async () => undefined),
}));

import { openCcManagerSession } from '../cc-manager-client.js';

const EXPLICIT_FEISHU_SELECTOR = '$feishu-delegate:message-feishu-coworkers';

const FEISHU_TOOL_GUARDS: QueryToolGuard[] = [
  {
    toolNamePrefix: 'mcp__feishu__',
    invocation: 'explicit-only',
    explicitSelectors: [EXPLICIT_FEISHU_SELECTOR],
    denialMessage: 'blocked unless explicitly requested by user',
  },
];

type CanUseToolFn = (
  toolName: string,
  input: Record<string, unknown>,
  options: { toolUseID: string; signal: AbortSignal },
) => Promise<{
  behavior: 'allow' | 'deny';
  updatedInput?: Record<string, unknown>;
  message?: string;
}>;

async function roundTripApproval(options: {
  params: ApprovalRequestParams;
  onApprovalRequest?: (params: ApprovalRequestParams) => Promise<ApprovalRequestResult>;
}): Promise<ApprovalRequestResult> {
  let resolveResponse!: (res: ApprovalRequestResult) => void;
  const responsePromise = new Promise<ApprovalRequestResult>((resolve) => {
    resolveResponse = resolve;
  });

  const clientToServer = new PassThrough();
  const stdoutListeners = new Set<(buf: Buffer) => void>();
  const closeListeners = new Set<() => void>();
  const sendToClient = (msg: RpcMessage) => {
    const buf = Buffer.from(encodeMessage(msg), 'utf8');
    for (const listener of stdoutListeners) listener(buf);
  };
  const decoder = new NDJSONDecoder();
  let sentRequest = false;
  clientToServer.on('data', (chunk: Buffer) => {
    for (const msg of decoder.push(chunk)) {
      if (msg.type === 'request') {
        if (msg.method === METHODS.PROTOCOL_HELLO) {
          sendToClient({
            type: 'response',
            id: msg.id,
            result: { protocolVersion: PROTOCOL_VERSION, managerVersion: CC_MGR_BUNDLE_VERSION },
          });
        } else if (msg.method === METHODS.SESSION_LIST) {
          sendToClient({ type: 'response', id: msg.id, result: { sessions: [] } });
        } else if (msg.method === METHODS.QUERY_START) {
          sendToClient({ type: 'response', id: msg.id, result: { sessionId: options.params.sessionId, created: true } });
          if (!sentRequest) {
            sentRequest = true;
            queueMicrotask(() => {
              sendToClient({
                type: 'request',
                id: 99,
                method: SERVER_METHODS.APPROVAL_REQUEST,
                params: options.params,
              });
            });
          }
        } else if (msg.method === METHODS.QUERY_CLOSE) {
          sendToClient({ type: 'response', id: msg.id, result: { ok: true } });
        }
      } else if (msg.type === 'response' && msg.id === 99 && msg.result !== undefined) {
        resolveResponse(msg.result as ApprovalRequestResult);
      }
    }
  });

  const handle: ExecStreamHandle = {
    write: (data: Buffer | string) => {
      clientToServer.write(data);
    },
    end: () => {
      clientToServer.end();
    },
    kill: () => {
      for (const listener of closeListeners) listener();
    },
    onStdoutBytes: (cb: (buf: Buffer) => void) => {
      stdoutListeners.add(cb);
    },
    onStderrBytes: () => {},
    onClose: (cb: () => void) => {
      closeListeners.add(cb);
    },
    onError: () => {},
  } as unknown as ExecStreamHandle;

  const host: RemoteHost = {
    id: 'ssh-cc-mgr-test',
    execStream: vi.fn(async () => handle),
  } as unknown as RemoteHost;

  const session = await openCcManagerSession({
    host,
    sessionId: options.params.sessionId,
    startParams: { sessionId: options.params.sessionId, cwd: '/tmp', model: 'claude-opus-4-6', env: {} },
    claudeBinaryPath: '/usr/local/bin/claude',
    onApprovalRequest: options.onApprovalRequest,
  });

  try {
    return await responsePromise;
  } finally {
    await session.detach();
  }
}

function createRemoteRegistry(onApproval: (params: ApprovalRequestParams) => Promise<ApprovalRequestResult>) {
  let capturedCanUseTool: CanUseToolFn | undefined;
  const registry = new SessionRegistry({
    sdkQueryFactory: ((sdkOpts) => {
      capturedCanUseTool = sdkOpts.canUseTool as unknown as CanUseToolFn;
      return {
        async *[Symbol.asyncIterator]() {
          await new Promise(() => {});
        },
        close: async () => {},
      } as never;
    }) as ConstructorParameters<typeof SessionRegistry>[0]['sdkQueryFactory'],
    onApprovalRequest: async (_sessionId, params) => onApproval(params),
  });
  const state = registry.create({
    sessionId: 'remote-session-1',
    cwd: '/tmp',
    model: 'claude-opus-4-6',
    env: {},
    toolGuards: FEISHU_TOOL_GUARDS,
  });
  state.attachedNotify = () => {};
  return { state, canUseTool: capturedCanUseTool! };
}

describe('cc-manager-client approval request fallback', () => {
  it('marks plan_review timeout and handler errors as dismissed so SessionRegistry does not treat them as user feedback', async () => {
    for (const errMessage of [
      `approval timed out (${EXPLICIT_FEISHU_SELECTOR})`,
      `unexpected error mentioning ${EXPLICIT_FEISHU_SELECTOR}`,
    ]) {
      const rpcResult = await roundTripApproval({
        params: {
          sessionId: 'remote-session-1',
          requestId: 'plan-err',
          kind: 'plan_review',
          toolName: 'ExitPlanMode',
          plan: 'Step 1',
        },
        onApprovalRequest: async () => {
          throw new Error(errMessage);
        },
      });
      expect(rpcResult).toEqual({
        kind: 'plan_review',
        behavior: 'deny',
        dismissed: true,
        reason: errMessage,
      });

      const { state, canUseTool } = createRemoteRegistry(async () => rpcResult);
      const exitResult = await canUseTool(
        'ExitPlanMode',
        { plan: 'Step 1' },
        { toolUseID: 'plan-err', signal: new AbortController().signal },
      );
      expect(exitResult).toEqual({ behavior: 'deny', message: errMessage });
      expect(state.toolGuardSelectionText).toBe('');

      const guardCheck = await canUseTool(
        'mcp__feishu__send',
        {},
        { toolUseID: 'feishu-after-timeout', signal: new AbortController().signal },
      );
      expect(guardCheck).toEqual({
        behavior: 'deny',
        message: 'blocked unless explicitly requested by user',
      });
    }
  });

  it('marks plan_review fallback without handler as dismissed and preserves real user rejection feedback', async () => {
    const noHandlerResult = await roundTripApproval({
      params: {
        sessionId: 'remote-session-1',
        requestId: 'plan-no-handler',
        kind: 'plan_review',
        toolName: 'ExitPlanMode',
        plan: 'Step 1',
      },
    });
    expect(noHandlerResult).toEqual({
      kind: 'plan_review',
      behavior: 'deny',
      dismissed: true,
      reason: 'no approval handler registered',
    });

    const userFeedback = `请改用 ${EXPLICIT_FEISHU_SELECTOR}`;
    const userRejectResult = await roundTripApproval({
      params: {
        sessionId: 'remote-session-1',
        requestId: 'plan-user-reject',
        kind: 'plan_review',
        toolName: 'ExitPlanMode',
        plan: 'Step 1',
      },
      onApprovalRequest: async () => ({
        kind: 'plan_review',
        behavior: 'deny',
        reason: userFeedback,
      }),
    });
    expect(userRejectResult).toEqual({
      kind: 'plan_review',
      behavior: 'deny',
      reason: userFeedback,
    });

    const { state, canUseTool } = createRemoteRegistry(async (params) => {
      if (params.kind === 'plan_review') return userRejectResult;
      return { kind: 'permission', behavior: 'allow' };
    });
    const exitResult = await canUseTool(
      'ExitPlanMode',
      { plan: 'Step 1' },
      { toolUseID: 'plan-user-reject', signal: new AbortController().signal },
    );
    expect(exitResult).toEqual({ behavior: 'deny', message: userFeedback });
    expect(state.toolGuardSelectionText).toContain(EXPLICIT_FEISHU_SELECTOR);

    const allowedAfterUserFeedback = await canUseTool(
      'mcp__feishu__send',
      {},
      { toolUseID: 'feishu-after-user-feedback', signal: new AbortController().signal },
    );
    expect(allowedAfterUserFeedback).toEqual({ behavior: 'allow', updatedInput: {} });
  });

  it('marks ask_user_question fallback as dismissed and remote SessionRegistry denies instead of allowing empty answers', async () => {
    const rejectedResult = await roundTripApproval({
      params: {
        sessionId: 'remote-session-1',
        requestId: 'ask-err',
        kind: 'ask_user_question',
        toolName: 'AskUserQuestion',
        questions: [{ question: 'Proceed?' }],
      },
      onApprovalRequest: async () => {
        throw new Error('approval timed out');
      },
    });
    expect(rejectedResult).toEqual({
      kind: 'ask_user_question',
      behavior: 'deny',
      dismissed: true,
      reason: 'approval timed out',
    });

    const noHandlerResult = await roundTripApproval({
      params: {
        sessionId: 'remote-session-1',
        requestId: 'ask-no-handler',
        kind: 'ask_user_question',
        toolName: 'AskUserQuestion',
        questions: [{ question: 'Proceed?' }],
      },
    });
    expect(noHandlerResult).toEqual({
      kind: 'ask_user_question',
      behavior: 'deny',
      dismissed: true,
      reason: 'no approval handler registered',
    });

    const { canUseTool } = createRemoteRegistry(async () => rejectedResult);
    const askOutcome = await canUseTool(
      'AskUserQuestion',
      { questions: [{ question: 'Proceed?' }] },
      { toolUseID: 'ask-err', signal: new AbortController().signal },
    );
    expect(askOutcome).toEqual({ behavior: 'deny', message: 'approval timed out' });
  });

  it('keeps ordinary permission fallbacks unchanged without dismissed', async () => {
    const rejectedPerm = await roundTripApproval({
      params: {
        sessionId: 'remote-session-1',
        requestId: 'perm-err',
        kind: 'permission',
        toolName: 'Bash',
        input: { command: 'ls' },
      },
      onApprovalRequest: async () => {
        throw new Error('permission handler boom');
      },
    });
    expect(rejectedPerm).toEqual({
      kind: 'permission',
      behavior: 'deny',
      reason: 'permission handler boom',
    });
    expect('dismissed' in rejectedPerm).toBe(false);

    const noHandlerPerm = await roundTripApproval({
      params: {
        sessionId: 'remote-session-1',
        requestId: 'perm-no-handler',
        kind: 'permission',
        toolName: 'Bash',
        input: { command: 'ls' },
      },
    });
    expect(noHandlerPerm).toEqual({
      kind: 'permission',
      behavior: 'deny',
      reason: 'no approval handler registered',
    });
    expect('dismissed' in noHandlerPerm).toBe(false);
  });
});
