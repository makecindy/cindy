import { randomUUID } from 'node:crypto';
import { assertSendDispatched, isTerminalAgentErrorEvent, type AgentEvent, type EngineKind, type Maker, type Session } from '@cindy/maker-core';
import type { GlobalMemoryTidyExecutionResult, TidyFailureReason } from './globalMemoryTidy.js';
import { parseAgentErrorCode, parseSubscriptionResetAtMs } from '@cindy/maker-shared/error-redaction';

export interface TidyTurnResources {
  getMaker(): Pick<Maker, 'createSession' | 'closeSession'> | null;
  resolveRoute(): Promise<{ agentKind: EngineKind; model: string; providerId?: string } | null>;
  hide(sessionId: string): Promise<unknown>;
  archive(sessionId: string): Promise<unknown>;
  warn(message: string, fields: Record<string, unknown>): void;
  assertCurrent?(): void;
  assertCleanupCurrent(): void;
}

const TIDY_TURN_MIN_TIMEOUT_MS = 6 * 60 * 1000;
const TIDY_TURN_MAX_TIMEOUT_MS = 12 * 60 * 1000;
const TIDY_TURN_PER_CANDIDATE_MS = 3 * 60 * 1000;

export async function executeGlobalTidyPrompt(resources: TidyTurnResources, input: {
  prompt: string;
  workingDir: string;
  extraDirs: string[];
  writableDirs: string[];
}): Promise<GlobalMemoryTidyExecutionResult> {
  const maker = resources.getMaker();
  if (!maker) {
    return { ok: false, output: 'Maker runtime is not ready', reason: 'not-ready' };
  }
  const route = await resources.resolveRoute();
  if (!route) {
    return { ok: false, output: 'No available model configured for memory tidy', reason: 'no-model' };
  }

  const ephemeralId = `global-memory-tidy-${randomUUID()}`;
  resources.assertCurrent?.();
  const sessionOptions: Parameters<Maker['createSession']>[0] = {
    id: ephemeralId,
    agentKind: route.agentKind,
    model: route.model,
    providerId: route.providerId,
    workingDir: input.workingDir,
    workspaceKind: 'dialogue',
    extraDirs: input.extraDirs,
    writableDirs: input.writableDirs,
    permissionMode: 'auto',
    makerMemoryEnabled: false,
    makerMemorySwitchOwned: true,
    title: 'Global Memory & Skill Tidy',
    consumesStartupUserPrompt: false,
  };
  let session: Session;
  try {
    session = resources.assertCurrent
      ? await maker.createSession(sessionOptions, undefined, { assertStartCurrent: () => resources.assertCurrent?.(), onCreated() {} })
      : await maker.createSession(sessionOptions);
  } catch (error) {
    const parsed = parseAgentErrorCode(error instanceof Error ? error.message : String(error));
    if (parsed?.code !== 'SUBSCRIPTION_POOL_MODEL_LIMITED') throw error;
    resources.assertCurrent?.();
    const reset = parseSubscriptionResetAtMs(parsed.fallback);
    const signedOut = parsed.fallback.split('\n').includes('otherAccountSignedOut=true');
    return {
      ok: false,
      reason: 'usage-limited',
      output: '[SUBSCRIPTION_POOL_MODEL_LIMITED] Subscription usage limit for this model'
        + (reset !== undefined ? '\nresetAtMs=' + reset : '')
        + (signedOut ? '\notherAccountSignedOut=true' : ''),
    };
  }
  try {
    resources.assertCleanupCurrent();
    await resources.hide(session.id);
  } catch (error) {
    resources.warn('failed to hide ephemeral global tidy session', { sessionId: session.id, error: String(error) });
  }

  let finalText = '';
  let streamedText = '';
  let terminalError: string | null = null;
  let terminalReason: TidyFailureReason | undefined;
  let settled = false;
  let resolveTurn!: () => void;
  const turnFinished = new Promise<void>((resolve) => {
    resolveTurn = resolve;
  });

  let timer: ReturnType<typeof setTimeout> | null = null;
  const finish = () => {
    if (settled) return;
    settled = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    unsubscribe();
    resolveTurn();
  };

  const unsubscribe = session.onEvent((event: AgentEvent) => {
    if (event.type === 'text') {
      const data = event.data as { text?: string; isFinal?: boolean } | undefined;
      const chunk = typeof data?.text === 'string' ? data.text : '';
      if (data?.isFinal) {
        finalText = chunk;
      } else if (chunk) {
        streamedText += chunk;
      }
      return;
    }
    if (event.type === 'done') {
      finish();
      return;
    }
    if (event.type === 'error' && isTerminalAgentErrorEvent(event)) {
      const data = event.data as { message?: string } | undefined;
      terminalError = typeof data?.message === 'string' && data.message.trim()
        ? data.message.trim()
        : 'Tidy turn failed';
      if (parseAgentErrorCode(terminalError)?.code === 'SUBSCRIPTION_POOL_MODEL_LIMITED') terminalReason = 'usage-limited';
      finish();
    }
  });

  const turnTimeoutMs = Math.min(
    TIDY_TURN_MAX_TIMEOUT_MS,
    Math.max(TIDY_TURN_MIN_TIMEOUT_MS, input.writableDirs.length * TIDY_TURN_PER_CANDIDATE_MS),
  );

  try {
    timer = setTimeout(() => {
      terminalError = 'Global memory tidy timed out';
      terminalReason = 'timeout';
      void session.abort().catch(() => {});
      finish();
    }, turnTimeoutMs);

    resources.assertCurrent?.();
    const sendAdmission: [{ onDispatching(): void }] | [] = resources.assertCurrent
      ? [{ onDispatching: () => resources.assertCurrent?.() }]
      : [];
    const sendOutcome = await session.send({ type: 'user', content: input.prompt }, ...sendAdmission);
    assertSendDispatched(sendOutcome, 'global-memory-tidy');

    await turnFinished;

    if (terminalError) {
      return { ok: false, output: terminalError, ...(terminalReason && { reason: terminalReason }), sessionId: session.id };
    }
    return { ok: true, output: (finalText || streamedText).trim(), sessionId: session.id };
  } catch (error) {
    finish();
    return {
      ok: false,
      output: error instanceof Error ? error.message : String(error),
      ...(terminalReason && { reason: terminalReason }),
      sessionId: session.id,
    };
  } finally {
    finish();
    await maker.closeSession(session.id).catch((error) => {
      resources.warn('failed to close ephemeral global tidy session', { sessionId: session.id, error: String(error) });
    });
    try {
      resources.assertCleanupCurrent();
      await resources.archive(session.id);
    } catch (error) {
      resources.warn('failed to auto-archive ephemeral global tidy session', { sessionId: session.id, error: String(error) });
    }
  }
}
