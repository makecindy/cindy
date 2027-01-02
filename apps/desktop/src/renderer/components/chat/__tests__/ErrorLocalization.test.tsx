// @vitest-environment jsdom
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cleanup, fireEvent, render, screen, act } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createInstance } from 'i18next';
import { classifyCodexError } from '../../../../../../../packages/maker-core/src/agents/codex/translator.js';
import { PiAgent } from '../../../../../../../packages/maker-core/src/agents/pi/index.js';
import { loadRejectedRequestHooks } from '../../../../../../../packages/maker-core/src/agents/pi/__tests__/cindyBridgeHooks.fixture.js';
import type { Logger } from '../../../../../../../packages/maker-core/src/interfaces/logger.js';
import { createPiTranslateContext, translatePiEvent } from '../../../../../../../packages/maker-core/src/agents/pi/translator.js';
import { createAsyncQueue } from '../../../../../../../packages/maker-core/src/agents/shared/async-queue.js';
import { createConsoleLogger } from '../../../../../../../packages/maker-core/src/interfaces/logger.js';
import type { AgentEvent } from '../../../../../../../packages/maker-core/src/types/events.js';
import type { Message } from '@/lib/ccAgent.types';
import { I18nextProvider } from 'react-i18next';
import { MemoryRouter } from 'react-router-dom';
import { usePendingToolRoute } from '@/lib/toolFailureRecovery';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { CLAUDE_REFUSAL_FALLBACK_UNAVAILABLE_MESSAGE, ACP_BYOK_PLUGIN_BINDING_REMOVED_REASON, ACP_BYOK_MODEL_RELAY_REVOKED_REASON, ACP_BYOK_MODEL_RELAY_REVOKED_MESSAGE, ACP_MODEL_NOT_OFFERED_MESSAGE } from '@cindy/maker-shared/error-redaction';
import { REMOTE_RUN_ENDED_REASON, REMOTE_RUN_MANUAL_RECOVERY_REASON } from '@cindy/maker-shared/synthetic-trigger';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import { remoteInterruption } from '../../../../main/remote-agent/__tests__/remoteInterruption.fixture';
import { AgentInputCoordinator } from '../../../../main/maker-ipc/agent-input-coordinator';
import type { AgentInputQueuedMessage } from '../../../../shared/agentInputQueue';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { SUPPORTED_LOCALES } from '../../../../shared/locale';
import { MANAGED_OLLAMA_PROVIDER_ID } from '../../../../shared/localModelRuntime';
import es from '@/i18n/locales/es/common.json';
import fr from '@/i18n/locales/fr/common.json';
import de from '@/i18n/locales/de/common.json';
import ptPT from '@/i18n/locales/pt-PT/common.json';
import ptBR from '@/i18n/locales/pt-BR/common.json';
import id from '@/i18n/locales/id/common.json';
import lzh from '@/i18n/locales/zh-Hant-x-lzh/common.json';
import lzhHans from '@/i18n/locales/zh-Hans-x-lzh/common.json';
import en from '@/i18n/locales/en/common.json';
import zhCN from '@/i18n/locales/zh-CN/common.json';
import zhTW from '@/i18n/locales/zh-TW/common.json';
import ja from '@/i18n/locales/ja/common.json';
import ko from '@/i18n/locales/ko/common.json';

vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: vi.fn() }) }));
vi.mock('@/hooks/useCodexRuntimeRoute', () => ({ useCodexRuntimeRoute: () => ({ authInjection: 'env-key' }) }));
vi.mock('@/hooks/useCodexSessionExpiredPrompt', () => ({ isCodexSessionExpiredError: () => false, useCodexSessionExpiredPrompt: () => vi.fn() }));
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => ({ providers: [], refetch: vi.fn() }) }));
vi.mock('@/hooks/useCodexAuth', () => ({ useCodexAuth: () => ({ state: { kind: 'disconnected' } }), isChatGptConnectionConnected: () => false }));
import * as directory from '@/features/device-link/useDeviceLinkDeviceList';
import { ErrorBanner } from '../ErrorBanner';
import { ErrorMessageCard } from '../ErrorMessageCard';
import { UserMessage } from '../UserMessage';
import { ErrorTailErrorBanner } from '../InterruptedTurnBanner';
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { Tooltip } from '@/components/ui/tooltip';
import { decodeRemoteErrorMessage, remoteErrorMessageForBanner, handleStreamEvent, mapServerMessages, EMPTY_SESSION_STATE } from '@/lib/makerChatStore';
import { buildErrorDiagnosisPrompt, prefillErrorDiagnosisDraft } from '@/lib/errorDiagnosisPrompt';
import { clearDraft, getDraft, plainTextToTiptapDoc, saveDraft } from '@/lib/composerDraftStore';
import { NEW_MAKER_DRAFT_KEY } from '@/features/cc-agent/newMakerDraftKeys';
import { getDraft as getNewMakerDraft, patchDraft } from '@/state/newMakerDraft';

const piTransport = vi.hoisted(() => ({
  onLine: undefined as ((line: string) => void) | undefined,
  token: '',
  model: { id: 'm', provider: 'cindy', api: 'openai-responses', contextWindow: 272_000 },
}));

vi.mock('../../../../../../../packages/maker-core/src/agents/pi/transport.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../../../../packages/maker-core/src/agents/pi/transport.js')>(),
  createPiStdioTransport: (opts: { cwd: string; env: Record<string, string | undefined> }) => {
    piTransport.token = opts.env.CINDY_PI_TURN_TOOL_POLICY ?? '';
    return {
      pid: 1234,
      onLine: (callback: (line: string) => void) => { piTransport.onLine = callback; return () => {}; },
      onClose: () => () => {},
      isClosed: () => false,
      close: async () => {},
      writeLine: async (line: string) => {
        const { type, id } = JSON.parse(line);
        if (!id) return;
        const data = type === 'get_state'
          ? { model: piTransport.model, sessionFile: path.join(opts.cwd, 'session.jsonl') }
          : { entries: [], commands: [] };
        piTransport.onLine?.(JSON.stringify({ id, type: 'response', command: type, success: true, data }));
      },
    };
  },
}));

const piLogger: Logger = {
  trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {},
  child: () => piLogger,
};

async function showPiContextOverflow(maxOutputTokens?: number, nextAttempt?: 'compaction' | 'auto_retry') {
  const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-context-overflow-'));
  const { model } = piTransport;
  const testPreflight = maxOutputTokens !== undefined;
  const agent = new PiAgent({
    auth: {
      getState: async () => ({ authenticated: true, identity: 'test', authSource: 'api-key' }),
      triggerLogin: async () => ({ authenticated: true }),
      logout: async () => {},
      getAuthEnv: async () => ({}),
    },
    runtimeConfig: { endpoint: 'http://127.0.0.1:9' },
    binaryPath: path.join(workingDir, 'pi'),
    logger: piLogger,
    capabilityAdditions: {
      availableModels: [{ id: model.id, displayName: 'Fixture', contextWindow: model.contextWindow, efforts: [], defaultEffort: null }],
    },
    resolvePiGatewayModelApi: () => 'openai-responses',
    resolvePiAgentHome: () => path.join(workingDir, 'agent-home'),
  });
  const send = (event: Record<string, unknown>) => piTransport.onLine!(JSON.stringify(event));
  try {
    const handle = await agent.startSession({ sessionId: 'pi-window', workingDir, model: model.id });
    try {
      await handle.send({ type: 'user', content: 'Read the file.' });
      send({ type: 'agent_start' });
      if (testPreflight) {
        const abort = vi.fn();
        const { fire } = await loadRejectedRequestHooks({ CINDY_PI_TURN_TOOL_POLICY: piTransport.token });
        const privateValues = {
          input: 'fixture private input', path: 'fixture-private-path', result: 'fixture private result',
          reasoning: 'fixtureOpaqueReasoning', description: 'fixture private tool description',
        };
        const input = [
          { role: 'user', content: [{ type: 'input_text', text: privateValues.input + '界'.repeat(300_000) }] },
          { type: 'reasoning', id: 'rs_read', summary: [], encrypted_content: privateValues.reasoning },
          { type: 'function_call', call_id: 'call_read', name: 'read', arguments: JSON.stringify({ path: privateValues.path }) },
          { type: 'function_call_output', call_id: 'call_read', output: privateValues.result },
        ];
        const report = vi.fn(send);
        await fire('before_provider_request', {
          type: 'before_provider_request', payload: {
            model: model.id, input, max_output_tokens: maxOutputTokens,
            tools: [{ type: 'function', name: 'read', description: privateValues.description }],
          },
        }, {
          model, abort, getContextUsage: () => ({ tokens: null, contextWindow: model.contextWindow }),
          ui: {
            setStatus: (statusKey: string, statusText: string) =>
              report({ type: 'extension_ui_request', method: 'setStatus', statusKey, statusText }),
            notify: (message: string, notifyType: string) =>
              report({ type: 'extension_ui_request', method: 'notify', message, notifyType }),
          },
        });
        expect(abort).toHaveBeenCalledOnce();
        const reports = JSON.stringify(report.mock.calls);
        for (const value of Object.values(privateValues)) expect(reports).not.toContain(value);
      }
      if (nextAttempt === 'compaction') {
        send({ type: 'compaction_start', reason: 'overflow' });
        send({ type: 'compaction_end', result: { tokensBefore: 300_000, estimatedTokensAfter: 45_000 } });
      } else if (nextAttempt === 'auto_retry') {
        send({ type: 'auto_retry_start', attempt: 1, maxAttempts: 1 });
      }
      const locallyBlocked = testPreflight && !nextAttempt;
      send({ type: 'message_end', message: {
        role: 'assistant', content: [], stopReason: locallyBlocked ? 'aborted' : 'error',
        errorMessage: locallyBlocked
          ? 'Request aborted'
          : 'API Error: 400 context_length_exceeded: maximum context length exceeded',
      } });
      send({ type: 'agent_end', messages: [] });
      send({ type: 'agent_settled' });
      let state = { ...EMPTY_SESSION_STATE, isStreaming: true };
      for await (const event of handle.events()) {
        state = handleStreamEvent(state, {
          sessionId: 'pi-window', source: 'pi', type: event.type, data: event.data,
        } as Parameters<typeof handleStreamEvent>[1]);
        if (event.type === 'done') break;
      }
      expect(state.errorReason).toBe('context-overflow');
      const i18n = createInstance();
      await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
      const { container, rerender } = render(<I18nextProvider i18n={i18n}>
        <ErrorBanner {...state} error={state.error!} agentKind="pi"
          remoteHostId={state.remoteHostId ?? undefined} onRetry={vi.fn()} />
      </I18nextProvider>);
      const liveText = container.textContent ?? '';
      if (locallyBlocked) {
        const estimate = screen.getByText(/本地预估.*未向模型发送/).textContent!;
        const [saved] = mapServerMessages([{
          id: 'pi-error', clientId: 'pi-error', sessionId: 'pi-window', role: 'error',
          createdAt: '2026-01-01T00:00:00Z', content: { message: state.error, reason: state.errorReason },
        }] as Message[]);
        rerender(<I18nextProvider i18n={i18n}>
          <ErrorTailErrorBanner errorText={saved!.content} errorReason={saved!.errorReason} onContinue={vi.fn()} onDismiss={vi.fn()} />
        </I18nextProvider>);
        expect(screen.getByText(estimate)).toBeTruthy();
        expect(screen.queryByTitle(zhCN.chat.errorBanner.retryTitle)).toBeNull();
        rerender(<I18nextProvider i18n={i18n}>
          <ErrorMessageCard message={saved!.content} reason={saved!.errorReason} />
        </I18nextProvider>);
        expect(screen.getByText(estimate)).toBeTruthy();
      }
      return liveText;
    } finally {
      await handle.close();
    }
  } finally {
    rmSync(workingDir, { recursive: true, force: true });
  }
}


const locales = { en, 'zh-CN': zhCN, 'zh-TW': zhTW, ja, ko, es, fr, de, 'pt-PT': ptPT, 'pt-BR': ptBR, id, 'zh-Hant-x-lzh': lzh, 'zh-Hans-x-lzh': lzhHans };
const raw = JSON.stringify({ error: {
  message: 'X-OpenAI-Internal-Codex-Responses-Lite requires `parallel_tool_calls` to be false.',
  type: 'invalid_request_error', code: 'unsupported_value', param: 'parallel_tool_calls',
} });
afterEach(cleanup);

it.each(['live', 'tail', 'history'] as const)('shows the measured lower bound and limit without a replay button in %s', async surface => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const reason = 'codex-local-request-body-limit';
  const message = 'request body too large: ≥48000000 bytes exceeds proxy limit of 44040192 bytes';
  const retry = vi.fn();
  render(<I18nextProvider i18n={i18n}>{surface === 'live'
    ? <ErrorBanner error={message} errorReason={reason} agentKind="codex" retryText="original" onRetry={retry} />
    : surface === 'tail'
      ? <ErrorTailErrorBanner errorText={message} errorReason={reason} onContinue={retry} onDismiss={vi.fn()} />
      : <ErrorMessageCard message={message} reason={reason} onRetry={retry} />}</I18nextProvider>);
  expect(screen.getByText(/≥48000000 字节.*上限 44040192 字节/)).toBeTruthy();
  expect(screen.queryByTitle(zhCN.chat.errorBanner.retryTitle)).toBeNull();
  expect(retry).not.toHaveBeenCalled();
});

it.each(['live', 'tail', 'history'] as const)('preserves explicit Codex model access denial in the %s translation', async surface => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const { data, message, reason } = classifyCodexError({
    message: 'unexpected status 403 Forbidden: {"error":{"code":"user_model_access_denied"}}',
  });
  const state = handleStreamEvent({ ...EMPTY_SESSION_STATE, isStreaming: true }, {
    sessionId: 'codex-denial', source: 'codex', type: 'error', data: { ...data, isTerminal: true },
  } as Parameters<typeof handleStreamEvent>[1]);
  expect(state.error).toContain('HTTP 403');
  render(<I18nextProvider i18n={i18n}>{surface === 'live'
    ? <ErrorBanner error={state.error!} errorReason={state.errorReason} agentKind="codex" onRetry={vi.fn()} />
    : surface === 'tail'
      ? <ErrorTailErrorBanner errorText={message} errorReason={reason} onContinue={vi.fn()} onDismiss={vi.fn()} />
      : <ErrorMessageCard message={message} reason={reason} />}</I18nextProvider>);
  expect(screen.getByText(zhCN.chat.errorBanner.modelAccessDenied)).toBeTruthy();
  expect(screen.queryByText(zhCN.chat.remoteError.MODEL_SELECTION_UNAVAILABLE)).toBeNull();
  if (surface === 'live') {
    fireEvent.click(screen.getByText(zhCN.chat.errorBanner.networkShowRaw));
    expect(screen.getByText(/HTTP 403/)).toBeTruthy();
  }
});

it.each(['live', 'queued', 'tail', 'history'])('explains the owner token limit without replay on %s', async surface => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const message = 'REHYDRATE_FAILED: [REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED] This provider account has reached its 30-day token usage limit.';
  const retry = vi.fn();
  render(<I18nextProvider i18n={i18n}>{surface === 'history'
    ? <ErrorMessageCard message={message} onRetry={retry} />
    : surface === 'tail'
      ? <ErrorTailErrorBanner errorText={message} onContinue={retry} onDismiss={vi.fn()} />
      : <ErrorBanner error={message} retryText={surface === 'queued' ? 'original' : undefined}
          onRetry={retry} onContinueAfterError={retry} />}</I18nextProvider>);
  expect(screen.getByText(/近 30 天.*用量上限.*远程与分享/)).toBeTruthy();
  expect(screen.queryByTitle(zhCN.chat.errorBanner.retryTitle)).toBeNull();
  expect(screen.queryByText(zhCN.chat.errorBanner.replyFailed)).toBeNull();
  expect(retry).not.toHaveBeenCalled();
});

it('shows how to unblock a reserved workspace in the live and saved error and keeps retry available', async () => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const reason = 'worktree-reservation-conflict';
  const message = 'Unable to continue in an isolated checkout.';
  const retry = vi.fn();
  const { rerender } = render(<I18nextProvider i18n={i18n}>
    <ErrorBanner error={message} errorReason={reason} agentKind="codex" retryText="original" onRetry={retry} />
  </I18nextProvider>);
  expect(screen.getByText(/已全部保留.*仍未检出.*隐藏.*保留 \.git.*移出.*重试/)).toBeTruthy();
  fireEvent.click(screen.getByTitle(zhCN.chat.errorBanner.retryTitle));
  expect(retry).toHaveBeenCalledWith('original');
  rerender(<I18nextProvider i18n={i18n}>
    <ErrorMessageCard message={message} reason={reason} />
  </I18nextProvider>);
  expect(screen.getByText(zhCN.logic.errors.worktreeReservationConflict)).toBeTruthy();
});

it.each([
  'API Error: 400 Invalid input: maximum of 32 items allowed in input.',
  JSON.stringify({ message: 'Gateway - ' + JSON.stringify({ error: { message: 'Invalid input: maximum of 91 items allowed in input.' } }) }),
])('explains an input item limit across live and saved errors without offering an empty retry (%#)', async message => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const hint = zhCN.chat.errorBanner.inputItemLimit;
  const retry = vi.fn();
  const { rerender } = render(<I18nextProvider i18n={i18n}>
    <ErrorBanner error={message} agentKind="pi" onRetry={vi.fn()} onContinueAfterError={vi.fn()} />
  </I18nextProvider>);
  expect(screen.getByText(hint)).toBeTruthy();
  expect(screen.queryByTitle(zhCN.chat.errorBanner.retryTitle)).toBeNull();
  rerender(<I18nextProvider i18n={i18n}>
    <ErrorTailErrorBanner errorText={message} onContinue={vi.fn()} onDismiss={vi.fn()} />
  </I18nextProvider>);
  expect(screen.getByText(hint)).toBeTruthy();
  expect(screen.queryByTitle(zhCN.chat.errorBanner.retryTitle)).toBeNull();
  rerender(<I18nextProvider i18n={i18n}><ErrorMessageCard message={message} /></I18nextProvider>);
  expect(screen.getByText(hint)).toBeTruthy();
  rerender(<I18nextProvider i18n={i18n}>
    <ErrorBanner error={message} errorReason="invalid_request" retryText="draft" onRetry={retry} />
  </I18nextProvider>);
  expect(screen.getByText(hint)).toBeTruthy();
  fireEvent.click(screen.getByTitle(zhCN.chat.errorBanner.retryTitle));
  expect(retry).toHaveBeenCalledWith('draft');
});

it.each([
  'API Error: 400 Invalid request',
  'Invalid input: maximum of 12 items allowed in tools.',
  'Invalid input: maximum of 8 items allowed in input.images.',
  JSON.stringify({ error: { message: 'Invalid request' }, debug: 'Invalid input: maximum of 91 items allowed in input.' }),
])('keeps other invalid requests distinct from an input item limit (%s)', async message => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const resume = vi.fn();
  render(<I18nextProvider i18n={i18n}>
    <ErrorTailErrorBanner errorText={message} onContinue={resume} onDismiss={vi.fn()} />
  </I18nextProvider>);
  expect(screen.queryByText(zhCN.chat.errorBanner.inputItemLimit)).toBeNull();
  fireEvent.click(screen.getByTitle(zhCN.chat.errorBanner.retryTitle));
  expect(resume).toHaveBeenCalledOnce();
});

it('distinguishes a Pi preflight estimate from a provider rejection live and after reopening', async () => {
  const ctx = createPiTranslateContext(createConsoleLogger());
  const queue = createAsyncQueue<AgentEvent>();
  const push = vi.spyOn(queue, 'push');
  translatePiEvent({ type: 'agent_start' }, queue, ctx);
  ctx.requestWindowExceeded = true;
  translatePiEvent({ type: 'agent_settled' }, queue, ctx);
  const event = push.mock.calls.find(([item]) => item.type === 'error')![0];
  const sessionId = 'pi-preflight';
  const live = handleStreamEvent({ ...EMPTY_SESSION_STATE, isStreaming: true }, {
    sessionId, source: 'pi', type: 'error', data: event.data,
  } as Parameters<typeof handleStreamEvent>[1]);
  const message = 'Even with shortened tool results, this request may exceed the context window. Compact the task or start a new task with smaller inputs.';
  expect(live).toMatchObject({ error: message, errorReason: 'context-overflow' });
  const [saved] = mapServerMessages([{
    id: 'error', clientId: 'error', sessionId, role: 'error', createdAt: '2026-01-01T00:00:00Z',
    content: { message, reason: 'context-overflow' },
  }] as Message[]);
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const { rerender } = render(<I18nextProvider i18n={i18n}>
    <ErrorBanner error={live.error!} errorReason={live.errorReason} agentKind="pi" onRetry={vi.fn()} onContinueAfterError={vi.fn()} />
  </I18nextProvider>);
  const checkEstimate = () => {
    expect(screen.getByText(/本地预估.*可能超过.*未向模型发送.*压缩上下文/)).toBeTruthy();
    expect(screen.queryByTitle(zhCN.chat.errorBanner.retryTitle)).toBeNull();
  };
  checkEstimate();
  rerender(<I18nextProvider i18n={i18n}>
    <ErrorTailErrorBanner errorText={saved!.content} errorReason={saved!.errorReason} onContinue={vi.fn()} onDismiss={vi.fn()} />
  </I18nextProvider>);
  checkEstimate();
  rerender(<I18nextProvider i18n={i18n}>
    <ErrorMessageCard message={saved!.content} reason={saved!.errorReason} />
  </I18nextProvider>);
  checkEstimate();
  rerender(<I18nextProvider i18n={i18n}>
    <ErrorMessageCard message={message} reason="context_length_exceeded" />
  </I18nextProvider>);
  expect(screen.getByText(zhCN.chat.errorBanner.contextOverflow)).toBeTruthy();
});

it.each([
  { maxOutputTokens: 16_384, availableInput: 267_904 },
  { maxOutputTokens: 1_024, availableInput: 270_976 },
])('shows the current input estimate and $availableInput available tokens after a Pi preflight block', async ({
  maxOutputTokens, availableInput,
}) => {
  const text = await showPiContextOverflow(maxOutputTokens);
  expect(text).toMatch(/本地预估.*未向模型发送/);
  const numbers = (text.match(/\d+(?:[,\u00a0\u202f]\d{3})*/g) ?? [])
    .map(value => Number(value.replace(/\D/g, '')));
  expect.soft(numbers, `用户看到的提示：${text}`).toContain(availableInput);
  expect(numbers).toContain(piTransport.model.contextWindow);
  expect(numbers).toContain(piTransport.model.contextWindow - availableInput);
  expect.soft(numbers.filter(value => value > availableInput && value !== piTransport.model.contextWindow),
    `用户看到的提示：${text}`).not.toHaveLength(0);
  expect(text).not.toContain('fixture private');
});

it('keeps ordinary context overflow guidance when Pi reports a provider rejection', async () => {
  const text = await showPiContextOverflow();
  expect(text).toContain(zhCN.chat.errorBanner.contextOverflow);
  expect(text).not.toMatch(/本地预估|未向模型发送/);
});

it.each(['compaction', 'auto_retry'] as const)('does not reuse Pi preflight counts after %s', async nextAttempt => {
  const text = await showPiContextOverflow(16_384, nextAttempt);
  expect(text).toContain(zhCN.chat.errorBanner.contextOverflow);
  expect(text).not.toMatch(/本地预估|267,?904/);
});

it('suggests context recovery for a local Pi Ollama template error only when measured usage is near the running window', async () => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const error = '500 {"error":{"message":"template: No user query found in messages."}}';
  const retry = vi.fn();
  const props = {
    error,
    agentKind: 'pi' as const,
    providerId: MANAGED_OLLAMA_PROVIDER_ID,
    contextTokens: 32_042,
    contextWindow: 32_768,
    retryText: 'continue',
    onRetry: retry,
    onContinueAfterError: vi.fn(),
  };
  const { rerender } = render(<I18nextProvider i18n={i18n}><ErrorBanner {...props} /></I18nextProvider>);
  expect(screen.getByText(zhCN.chat.errorBanner.piOllamaContextNearLimit)).toBeTruthy();
  expect(screen.queryByText(zhCN.chat.errorBanner.replyFailed)).toBeNull();
  fireEvent.click(screen.getByTitle(zhCN.chat.errorBanner.retryTitle));
  expect(retry).toHaveBeenCalledWith('continue');
  fireEvent.click(screen.getByRole('button', { name: zhCN.chat.errorBanner.networkShowRaw }));
  expect(screen.getByText(error)).toBeTruthy();
  rerender(<I18nextProvider i18n={i18n}>
    <ErrorTailErrorBanner
      errorText={error}
      agentKind="pi"
      providerId={MANAGED_OLLAMA_PROVIDER_ID}
      contextTokens={32_042}
      contextWindow={32_768}
      onContinue={vi.fn()}
      onDismiss={vi.fn()}
    />
  </I18nextProvider>);
  expect(screen.getByText(zhCN.chat.errorBanner.piOllamaContextNearLimit)).toBeTruthy();
  for (const guard of [
    { contextTokens: 2_048, contextWindow: 32_768 },
    { contextTokens: 0, contextWindow: 32_768 },
    { contextTokens: undefined, contextWindow: 32_768 },
    { contextTokens: 32_042, contextWindow: undefined },
    { providerId: 'openai' },
    { providerId: MANAGED_OLLAMA_PROVIDER_ID, errorSourceProviderId: 'custom-ollama' },
    { providerId: MANAGED_OLLAMA_PROVIDER_ID, errorSourceProviderPending: true },
    { agentKind: 'codex' as const },
    { remoteHostId: 'host-1' },
  ]) {
    rerender(<I18nextProvider i18n={i18n}><ErrorBanner {...props} {...guard} /></I18nextProvider>);
    expect(screen.getByText(zhCN.chat.errorBanner.replyFailed)).toBeTruthy();
    expect(screen.queryByText(zhCN.chat.errorBanner.piOllamaContextNearLimit)).toBeNull();
  }
  rerender(<I18nextProvider i18n={i18n}>
    <ErrorBanner {...props} providerId="custom-ollama" errorSourceProviderId={MANAGED_OLLAMA_PROVIDER_ID} />
  </I18nextProvider>);
  expect(screen.getByText(zhCN.chat.errorBanner.piOllamaContextNearLimit)).toBeTruthy();
});

it.each(['context-overflow', 'context_length_exceeded', undefined])('guides a request overflow to a new task (%s)', async reason => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const message = 'API Error: 400 maximum context length exceeded (493214 input + 65536 output > 524288)';
  const { rerender } = render(<I18nextProvider i18n={i18n}>
    <ErrorBanner error={message} errorReason={reason} agentKind="cc"
      onRetry={vi.fn()} onContinueAfterError={vi.fn()} />
  </I18nextProvider>);
  expect(screen.getByText(/本次请求超过了模型的上下文上限。可以新建任务/)).toBeTruthy();
  expect(screen.queryByTitle(zhCN.chat.errorBanner.retryTitle)).toBeNull();
  rerender(<I18nextProvider i18n={i18n}>
    <ErrorTailErrorBanner errorText={message} errorReason={reason} onContinue={vi.fn()} onDismiss={vi.fn()} />
  </I18nextProvider>);
  expect(screen.getByText(/本次请求超过了模型的上下文上限。可以新建任务/)).toBeTruthy();
  expect(screen.queryByTitle(zhCN.chat.errorBanner.retryTitle)).toBeNull();
  rerender(<I18nextProvider i18n={i18n}>
    <ErrorMessageCard message={message} reason={reason} />
  </I18nextProvider>);
  expect(screen.getByText(/本次请求超过了模型的上下文上限。可以新建任务/)).toBeTruthy();
});

describe('companion default model hint', () => {
  const unknown = '[MODEL_CONTEXT_USAGE_UNKNOWN] The context cannot be verified';
  const show = async (locale: keyof typeof locales, error: string, surface: 'live' | 'tail', props: { sessionSource?: string; deviceLinkDeviceId?: string; remoteHostId?: string; agentDeviceId?: string }) => {
    const i18n = createInstance();
    await i18n.init({ lng: locale, resources: { [locale]: { translation: locales[locale] } } });
    const { container } = render(<MemoryRouter><I18nextProvider i18n={i18n}>{surface === 'tail'
      ? <ErrorTailErrorBanner errorText={error} agentKind="pi" {...props} onReselectFailedModel={vi.fn()} onContinue={vi.fn()} onDismiss={vi.fn()} />
      : <ErrorBanner error={error} agentKind="pi" {...props} inputNotDispatched queuedSendRecovery retryText="original" onRetry={vi.fn()} onReselectFailedModel={vi.fn()} />}</I18nextProvider></MemoryRouter>);
    const shown = { text: container.textContent ?? '', buttons: [...container.querySelectorAll('button')].map(button => button.textContent || button.title) };
    cleanup();
    return shown;
  };

  it.each(SUPPORTED_LOCALES)('names both models only for unknown usage in %s', async locale => {
    const details = 'private RPC response models=["Current","Pool target"]';
    const { text } = await show(locale, '[MODEL_CONTEXT_USAGE_UNKNOWN] ' + details, 'live', {});
    expect(text).toMatch(/Current.*Pool target/);
    expect(text).not.toMatch(/private|models=|{{/);
    const window = await show(locale, '[MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN] ' + details, 'tail', {});
    expect(window.text).toContain(locales[locale].ipcError.MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN);
    expect(window.text).not.toContain('Pool target');
  });

  it('omits unsafe labels while retaining a known target', async () => {
    const { text } = await show('zh-CN', unknown + ' models=["Bearer private","Pool target"]', 'tail', {});
    expect(text).toContain('目标模型：Pool target');
    expect(text).not.toMatch(/Bearer|private|cannot be verified/);
  });

  it.each(SUPPORTED_LOCALES)('follows the original notice and names the real settings path in %s', async locale => {
    const { ipcError, settings, bots } = locales[locale];
    for (const surface of ['live', 'tail'] as const) {
      const companion = await show(locale, unknown, surface, { sessionSource: 'bot' });
      const ordinary = await show(locale, unknown, surface, { sessionSource: 'desktop' });
      const [before, hint] = companion.text.split(ipcError.MODEL_CONTEXT_USAGE_UNKNOWN);
      expect(before).toBe('');
      expect(hint).toContain(`${settings.tabs.providers} → ${settings.tabs.modelGroups}`);
      expect(hint).toContain(bots.lifecycle.restart);
      expect(hint).not.toMatch(/\{\{|chat\.errorBanner/);
      expect(ordinary.text).toContain(ipcError.MODEL_CONTEXT_USAGE_UNKNOWN);
      expect(ordinary.text).not.toContain('→');
      expect(ordinary.text).not.toContain(bots.lifecycle.restart);
      expect(companion.buttons).toEqual(ordinary.buttons);
    }
  });

  it('uses the approved Chinese sentence', async () => {
    expect((await show('zh-CN', unknown, 'live', { sessionSource: 'bot' })).text)
      .toContain(`${zhCN.ipcError.MODEL_CONTEXT_USAGE_UNKNOWN}。如果刚改过伙伴的默认模型，可在「模型供应商 → 智能路由」里改回原模型。若仍无法切换，请到伙伴设置里选择「重启伙伴」重建上下文（历史记录和待发消息会保留，失败的待切换模型选择会被清理），重启后重新选择可用或上下文窗口较小的模型再发送。`);
  });

  it('is only shown for a companion on this computer, not on another of the user\'s devices', async () => {
    const remoteCases = [
      { sessionSource: 'bot', deviceLinkDeviceId: 'other-computer' },
      { sessionSource: 'bot', remoteHostId: 'ssh-other-computer' },
      { sessionSource: 'bot', agentDeviceId: 'other-computer' },
    ];
    for (const surface of ['live', 'tail'] as const) {
      const local = await show('zh-CN', unknown, surface, { sessionSource: 'bot' });
      expect(local.text).toContain('智能路由');
      expect(local.text).toContain('重启伙伴');
      for (const props of remoteCases) {
        const remote = await show('zh-CN', unknown, surface, props);
        expect(remote.text).toContain(zhCN.ipcError.MODEL_CONTEXT_USAGE_UNKNOWN);
        expect(remote.text).not.toContain('智能路由');
        expect(remote.text).not.toContain('重启伙伴');
      }
    }
  });

  it.each([
    ['ordinary tasks', unknown, { sessionSource: 'desktop' }],
    ['an unknown source', unknown, {}],
    ['shared task guests', unknown, { sessionSource: 'bot', deviceLinkDeviceId: sharedTaskHostPeer('shared-task', 'desktop') }],
    ['a generic refusal', '[PRECONDITION_FAILED] The context cannot be verified', { sessionSource: 'bot' }],
    ['an unknown target window', '[MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN] The context cannot be verified', { sessionSource: 'bot' }],
  ])('stays hidden for %s', async (_name, error, props) => {
    for (const surface of ['live', 'tail'] as const) {
      const { text } = await show('zh-CN', error, surface, props);
      expect(text).not.toBe('');
      expect(text).not.toContain('智能路由');
    }
  });
});

it.each([false, true])('only offers model selection for a confirmed binding removal on the %s history surface', async (past) => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const choose = vi.fn();
  const retry = vi.fn();
  const banner = (reason: string) => <I18nextProvider i18n={i18n}>
    {past ? <ErrorTailErrorBanner errorText={ACP_BYOK_MODEL_RELAY_REVOKED_MESSAGE} errorReason={reason}
      onContinue={retry} onDismiss={vi.fn()} onReselectFailedModel={choose} />
      : <ErrorBanner error={ACP_BYOK_MODEL_RELAY_REVOKED_MESSAGE} errorReason={reason}
          retryText="original" onRetry={retry} onReselectFailedModel={choose} />}
  </I18nextProvider>;
  const { rerender } = render(banner(ACP_BYOK_PLUGIN_BINDING_REMOVED_REASON));
  expect(screen.getByText(zhCN.chat.errorBanner.byokPluginBindingRemoved)).toBeTruthy();
  expect(screen.queryByRole('button', { name: zhCN.chat.errorBanner.retry })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: zhCN.chat.errorBanner.chooseAnotherModel }));
  expect(choose).toHaveBeenCalledOnce();
  expect(retry).not.toHaveBeenCalled();

  rerender(banner(ACP_BYOK_MODEL_RELAY_REVOKED_REASON));
  expect(screen.getByText(zhCN.chat.errorBanner.byokModelRelayRevoked)).toBeTruthy();
  expect(screen.queryByRole('button', { name: zhCN.chat.errorBanner.chooseAnotherModel })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: zhCN.chat.errorBanner.retry }));
  expect(retry).toHaveBeenCalledOnce();
});

it.each([
  `LAZY_CREATE_FAILED: ${ACP_MODEL_NOT_OFFERED_MESSAGE}`,
  'REHYDRATE_FAILED: The agent does not offer model "premium"',
])('offers a separate model picker and queue retry for undispatched ACP startup failures (%s)', async error => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const choose = vi.fn();
  const retry = vi.fn();
  const banner = (props: Partial<React.ComponentProps<typeof ErrorBanner>> = {}) => <I18nextProvider i18n={i18n}>
    <ErrorBanner agentKind="acp" error={error} inputNotDispatched queuedSendRecovery retryText="original"
      onRetry={retry} onReselectFailedModel={choose} {...props} />
  </I18nextProvider>;
  const { rerender } = render(banner());
  const picker = () => screen.queryByRole('button', { name: zhCN.chat.errorBanner.chooseAnotherModel });
  expect(screen.getByText(zhCN.chat.errorBanner.acpModelNotOffered)).toBeTruthy();
  expect(screen.getByText(zhCN.chat.errorBanner.queuedSendRecovery)).toBeTruthy();
  fireEvent.click(picker()!);
  expect(choose).toHaveBeenCalledOnce();
  expect(retry).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTitle(zhCN.chat.errorBanner.retryTitle));
  expect(retry).toHaveBeenCalledWith('original');
  for (const props of [
    { inputNotDispatched: false }, { isRecoverable: true }, { agentKind: 'pi' as const },
    { onReselectFailedModel: undefined }, { error: 'LAZY_CREATE_FAILED: The agent did not select model "premium"' },
    { error: 'SEND_FAILED: The agent does not offer model "premium"' },
  ]) {
    rerender(banner(props));
    expect(picker()).toBeNull();
  }
});

it.each(['LAZY_CREATE_FAILED', 'REHYDRATE_FAILED'])('keeps Pi pool guidance for remote actions and history without consuming the queue error (%s)', async code => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const error = `${code}: Model 'chatgpt/gpt-6.3-astra' is unavailable in the current Pi catalog.`;
  expect.soft(decodeRemoteErrorMessage(error)).toBe(decodeRemoteErrorMessage('No subscription account is available'));
  expect(remoteErrorMessageForBanner(new Error(error))).toBe(error);
  render(<I18nextProvider i18n={i18n}><ErrorMessageCard message={error} onRetry={vi.fn()} /></I18nextProvider>);
  expect(screen.getByText(zhCN.chat.subscriptionAccountError.poolUnavailable)).toBeTruthy();
  expect(screen.queryByTitle(zhCN.chat.errorBanner.retryTitle)).toBeNull();
});

it.each([
  "LAZY_CREATE_FAILED: Model 'chatgpt/gpt-6.3-astra' is unavailable in the current Pi catalog.",
  "LAZY_CREATE_FAILED: Model 'chatgpt/gpt-6.3-astra' is unavailable in the current Pi catalog. Choose a different model for this task.",
  "REHYDRATE_FAILED: Model 'chatgpt/gpt-6.3-astra' is unavailable in the current Pi catalog.",
  "REHYDRATE_FAILED: Model 'chatgpt/gpt-6.3-astra' is unavailable in the current Pi catalog. Choose a different model for this task.",
])('offers a separate model picker and queue retry for undispatched Pi catalog failures (%s)', async error => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const choose = vi.fn();
  const retry = vi.fn();
  const banner = (props: Partial<React.ComponentProps<typeof ErrorBanner>> = {}) => <I18nextProvider i18n={i18n}>
    <ErrorBanner agentKind="pi" error={error} inputNotDispatched queuedSendRecovery retryText="original"
      onRetry={retry} onReselectFailedModel={choose} {...props} />
  </I18nextProvider>;
  const { rerender } = render(banner());
  const picker = () => screen.queryByRole('button', { name: zhCN.chat.errorBanner.chooseAnotherModel });
  expect(screen.getByText(zhCN.chat.errorBanner.piModelUnavailable)).toBeTruthy();
  expect(screen.getByText(zhCN.chat.errorBanner.queuedSendRecovery)).toBeTruthy();
  fireEvent.click(picker()!);
  expect(choose).toHaveBeenCalledOnce();
  expect(retry).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTitle(zhCN.chat.errorBanner.retryTitle));
  expect(retry).toHaveBeenCalledWith('original');
  for (const props of [
    { inputNotDispatched: false }, { isRecoverable: true }, { agentKind: 'acp' as const },
    { onReselectFailedModel: undefined },
    { error: `Upstream said: ${error}` },
    { error: `${error}\n` },
  ]) {
    rerender(banner(props));
    expect(picker()).toBeNull();
  }
});

it.each([
  [undefined, '400:', { message: 'local/vision-lite:v3 does not support tools' }],
  ['turn-failed', '400:', { error: { message: 'Model vision-small does not support tools.' } }],
  [undefined, '400', { error: { type: 'invalid_request_error', message: 'Model vision-small does not support tools.' } }],
] as const)('explains unsupported tool calls in live and historical replies with reason %s (%s)', async (reason, prefix, payload) => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const error = `${prefix} ${JSON.stringify(payload)}`;
  const choose = vi.fn();
  const retry = vi.fn();
  const view = (history: boolean, onReselectFailedModel?: () => void) => <I18nextProvider i18n={i18n}>
    {history
      ? <ErrorMessageCard message={error} reason={reason} onReselectFailedModel={onReselectFailedModel} onRetry={retry} />
      : <ErrorBanner error={error} errorReason={reason} agentKind="pi" retryText="original" onRetry={retry} onReselectFailedModel={onReselectFailedModel} />}
  </I18nextProvider>;
  const { rerender } = render(view(false, choose));
  const picker = () => screen.queryByRole('button', { name: zhCN.chat.errorBanner.chooseAnotherModel });
  for (const history of [false, true]) {
    rerender(view(history, choose));
    expect(screen.getByText(zhCN.chat.errorBanner.modelToolsUnsupported)).toBeTruthy();
    expect(screen.queryByTitle(zhCN.chat.errorBanner.retryTitle)).toBeNull();
    fireEvent.click(picker()!);
    rerender(view(history));
    expect(screen.getByText(zhCN.chat.errorBanner.modelToolsUnsupported)).toBeTruthy();
    expect(picker()).toBeNull();
    expect(screen.queryByTitle(zhCN.chat.errorBanner.retryTitle)).toBeNull();
  }
  expect(choose).toHaveBeenCalledTimes(2);
  expect(retry).not.toHaveBeenCalled();
});

it.each(['retained input', 'continuation'])('restores %s only after the live tool failure changes model', async mode => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const error = '400: {"message":"vision-lite does not support tools"}';
  const retry = vi.fn();
  const resume = vi.fn().mockResolvedValue(undefined);
  const choose = vi.fn();
  const banner = (modelId?: string, failureId = 'first') => <I18nextProvider i18n={i18n}>
    <ErrorBanner error={error} failureId={failureId} agentKind="pi" modelId={modelId}
      retryText={mode === 'retained input' ? 'original' : undefined} getRecoveryClientId={() => 'turn-1'}
      onRetry={retry} onContinueAfterError={resume} onReselectFailedModel={choose} />
  </I18nextProvider>;
  const { rerender } = render(banner());
  const action = () => screen.queryByTitle(zhCN.chat.errorBanner.retryTitle);
  rerender(banner('vision-lite'));
  fireEvent.click(screen.getByRole('button', { name: zhCN.chat.errorBanner.chooseAnotherModel }));
  expect(choose).toHaveBeenCalledOnce();
  expect(action()).toBeNull();
  rerender(banner('vision-lite#billing=api'));
  expect(action()).toBeNull();
  rerender(banner('tool-model'));
  expect(screen.queryByText(zhCN.chat.errorBanner.modelToolsUnsupported)).toBeNull();
  expect(action()).toBeTruthy();
  expect(retry).not.toHaveBeenCalled();
  expect(resume).not.toHaveBeenCalled();
  rerender(banner('vision-lite'));
  expect(action()).toBeNull();
  rerender(banner('tool-model'));
  await act(async () => { fireEvent.click(action()!); });
  if (mode === 'retained input') {
    expect(retry).toHaveBeenCalledWith('original', 'turn-1');
    expect(resume).not.toHaveBeenCalled();
  } else {
    expect(resume).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
  }
  rerender(banner('tool-model', 'second'));
  expect(action()).toBeNull();
  expect(screen.getByText(zhCN.chat.errorBanner.modelToolsUnsupported)).toBeTruthy();
});

it.each([false, true])('restores explicit continuation for the same reopened tool failure after switching models (saved reply: %s)', async savedInterruptedReply => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const resume = vi.fn();
  const choose = vi.fn();
  const banner = (modelId: string, failureId = 'session-a:row-1') => <I18nextProvider i18n={i18n}>
    <ErrorTailErrorBanner errorText={'400: {"message":"vision-lite does not support tools"}'} errorReason="turn-failed"
      failureId={failureId} agentKind="pi" modelId={modelId} savedInterruptedReply={savedInterruptedReply}
      onContinue={resume} onReselectFailedModel={choose} onDismiss={vi.fn()} />
  </I18nextProvider>;
  const { rerender } = render(banner('vision-lite'));
  const action = () => screen.queryByTitle(savedInterruptedReply ? zhCN.chat.errorBanner.silentStopContinueTitle : zhCN.chat.errorBanner.retryTitle);
  expect(action()).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: zhCN.chat.errorBanner.chooseAnotherModel }));
  expect(choose).toHaveBeenCalledOnce();
  rerender(banner('vision-lite#billing=api'));
  expect(action()).toBeNull();
  rerender(banner('tool-model'));
  expect(action()).toBeTruthy();
  expect(resume).not.toHaveBeenCalled();
  rerender(banner('vision-lite'));
  expect(action()).toBeNull();
  rerender(banner('tool-model'));
  await act(async () => { fireEvent.click(action()!); });
  expect(resume).toHaveBeenCalledOnce();
  rerender(banner('tool-model', 'session-a:row-2'));
  expect(action()).toBeNull();
  rerender(banner('vision-lite', 'session-b:row-2'));
  expect(action()).toBeNull();
});

it.each(['live', 'reopened'])('keeps the original failed model across a %s banner remount', async surface => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const error = '400: {"message":"vision-lite does not support tools"}';
  const recover = vi.fn();
  const banner = (modelId: string, failureId = 'remount:' + surface) => <I18nextProvider i18n={i18n}>
    {surface === 'live'
      ? <ErrorBanner error={error} modelId={modelId} failureId={failureId} retryText="original" onRetry={recover} />
      : <ErrorTailErrorBanner errorText={error} modelId={modelId} failureId={failureId} onContinue={recover} onDismiss={vi.fn()} />}
  </I18nextProvider>;
  const action = () => screen.queryByTitle(zhCN.chat.errorBanner.retryTitle);
  const first = render(banner('vision-lite'));
  first.rerender(banner('tool-model'));
  expect(action()).toBeTruthy();
  first.unmount();
  const returned = render(banner('tool-model'));
  expect(action()).toBeTruthy();
  expect(recover).not.toHaveBeenCalled();
  returned.rerender(banner('vision-lite#billing=api'));
  expect(action()).toBeNull();
  returned.rerender(banner('tool-model', 'another:' + surface));
  expect(action()).toBeNull();
  returned.unmount();
  const owner = getDataOwnerGeneration();
  try {
    setDataOwnerGeneration('different-owner');
    render(banner('tool-model'));
    expect(action()).toBeNull();
  } finally {
    setDataOwnerGeneration(owner.dataOwnerId);
  }
});

it.each(['before', 'after', 'immediate'])('preserves tool recovery across delayed persistence (%s)', async timing => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const recover = vi.fn();
  const error = '400: {"message":"vision-lite does not support tools"}';
  const selection = { type: 'route' as const, id: 'work', deviceId: 'one' };
  const instance = 'instance:' + timing;
  const saved = 'persisted:' + timing;
  let finishChoice: (() => void) | undefined;
  function Notice({ persisted = false, reopened = false }) {
    const failureId = persisted ? saved : instance;
    const [pendingModelSwitch, record] = usePendingToolRoute(failureId, {
      selection, routeName: 'Work', autoSwitch: false, pendingSwitch: timing !== 'immediate',
    }, reopened ? undefined : instance);
    const props = {
      failureId, pendingModelSwitch, modelId: timing === 'immediate' && persisted ? 'tool-model' : 'vision-lite',
      onReselectFailedModel: () => { finishChoice = () => record(selection, 'tool-model'); },
    };
    return <I18nextProvider i18n={i18n}>
      {reopened
        ? <ErrorTailErrorBanner {...props} errorText={error} onContinue={recover} onDismiss={vi.fn()} />
        : <ErrorBanner {...props} error={error} retryText="original" onRetry={recover} />}
    </I18nextProvider>;
  }
  const action = () => screen.queryByTitle(zhCN.chat.errorBanner.retryTitle);
  const live = render(<Notice />);
  expect(action()).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: zhCN.chat.errorBanner.chooseAnotherModel }));
  if (timing === 'before') act(() => finishChoice!());
  live.rerender(<Notice persisted />);
  if (timing === 'after') {
    expect(action()).toBeNull();
    act(() => finishChoice!());
  }
  expect(action()).toBeTruthy();
  live.unmount();
  render(<Notice persisted reopened />);
  expect(recover).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(action()!); });
  expect(recover).toHaveBeenCalledOnce();
});

it.each(['live', 'reopened'])('only recovers the %s banner for a matching deferred route with a new model', async surface => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const recover = vi.fn();
  const selection = { type: 'route' as const, id: 'work', deviceId: 'one' };
  const error = '400: {"message":"vision-lite does not support tools"}';
  function RoutedBanner({ pending = true, deviceId = 'one', routeId = 'work', model = 'tool-model' }) {
    const failureId = 'managed:' + surface;
    const [pendingModelSwitch, recordRoute] = usePendingToolRoute(failureId, {
      selection: { ...selection, id: routeId, deviceId }, routeName: 'Work', autoSwitch: false, pendingSwitch: pending,
    });
    const props = {
      failureId, modelId: 'vision-lite', pendingModelSwitch,
      onReselectFailedModel: () => recordRoute(selection, model),
    };
    return <I18nextProvider i18n={i18n}>
      {surface === 'live'
        ? <ErrorBanner {...props} error={error} retryText="original" onRetry={recover} />
        : <ErrorTailErrorBanner {...props} errorText={error} onContinue={recover} onDismiss={vi.fn()} />}
    </I18nextProvider>;
  }
  const choose = () => fireEvent.click(screen.getByRole('button', { name: zhCN.chat.errorBanner.chooseAnotherModel }));
  const action = () => screen.queryByTitle(zhCN.chat.errorBanner.retryTitle);
  const initial = render(<RoutedBanner model="vision-lite#billing=api" />);
  choose();
  expect(action()).toBeNull();
  initial.rerender(<RoutedBanner pending={false} />);
  choose();
  expect(action()).toBeNull();
  initial.rerender(<RoutedBanner deviceId="two" />);
  expect(action()).toBeNull();
  initial.rerender(<RoutedBanner routeId="another" />);
  expect(action()).toBeNull();
  initial.rerender(<RoutedBanner />);
  expect(action()).toBeTruthy();
  initial.unmount();
  const returned = render(<RoutedBanner />);
  expect(recover).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(action()!); });
  expect(recover).toHaveBeenCalledOnce();
  returned.rerender(<RoutedBanner pending={false} />);
  expect(action()).toBeNull();
});

it.each(['live', 'reopened'])('allows manual recovery for a staged model switch on a %s tool failure', async surface => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const error = '400: {"message":"vision-lite does not support tools"}';
  const retry = vi.fn();
  const resume = vi.fn();
  const banner = (model?: string, preparation?: 'preparing' | 'failed') => {
    const props = {
      agentKind: 'pi' as const, modelId: 'vision-lite', failureId: 'task:failure',
      pendingModelSwitch: model ? { model, preparation } : null,
    };
    return <I18nextProvider i18n={i18n}>
      {surface === 'live'
        ? <ErrorBanner {...props} error={error} retryText="original" onRetry={retry} />
        : <ErrorTailErrorBanner {...props} errorText={error} onContinue={resume} onDismiss={vi.fn()} />}
    </I18nextProvider>;
  };
  const action = () => screen.queryByTitle(zhCN.chat.errorBanner.retryTitle);
  const { rerender } = render(banner());
  expect(action()).toBeNull();
  rerender(banner('vision-lite#billing=api'));
  expect(action()).toBeNull();
  rerender(banner('tool-model'));
  expect(action()).toBeTruthy();
  for (const state of ['preparing', 'failed'] as const) {
    rerender(banner('tool-model', state));
    expect(action()).toBeNull();
  }
  rerender(banner());
  expect(action()).toBeNull();
  rerender(banner('tool-model'));
  expect(retry).not.toHaveBeenCalled();
  expect(resume).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(action()!); });
  if (surface === 'live') {
    expect(retry).toHaveBeenCalledWith('original');
    expect(resume).not.toHaveBeenCalled();
  } else {
    expect(resume).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
  }
});

it('keeps unrelated tool errors and explicit safety guidance separate from unsupported tool calls', async () => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const choose = vi.fn();
  const view = (error: string, reason?: string) => <I18nextProvider i18n={i18n}>
    <ErrorBanner error={error} errorReason={reason} agentKind="pi" onRetry={vi.fn()} onReselectFailedModel={choose} />
  </I18nextProvider>;
  const unsupported = JSON.stringify({ message: 'vision-lite does not support tools' });
  const { rerender } = render(view(`400: ${unsupported}`, 'provider-safety-refusal'));
  expect(screen.getByText(zhCN.chat.errorBanner.providerSafetyRefusal)).toBeTruthy();
  for (const error of [
    `500: ${unsupported}`, `Received 400: ${unsupported}`,
    '400: {"message":"vision-lite does not support parallel tool calls"}',
    '400: {"message":"invalid tool schema","input":"vision-lite does not support tools"}',
    '400: {"message":"vision-lite does not support tools with streaming"}',
  ]) {
    rerender(view(error));
    expect(screen.queryByText(zhCN.chat.errorBanner.modelToolsUnsupported)).toBeNull();
    expect(screen.queryByRole('button', { name: zhCN.chat.errorBanner.chooseAnotherModel })).toBeNull();
  }
});

describe('remote model window refusals', () => {
  const current = 'claude-opus-5-5';
  const target = 'claude-opus-5-6';
  const prefix = `[PRECONDITION_FAILED] Cannot switch from ${current} to ${target}. `;
  const chooseKnown = 'Select the previous model or one with a known context window.';
  const cases = [
    ['The remote model catalog is stale. Select the previous model or retry after the catalog refreshes.', '远程模型目录已过期'],
    [`The target context window could not be verified in the remote catalog. ${chooseKnown}`, '无法核实目标型号的窗口大小'],
    [`The remote catalog could not be checked. ${chooseKnown}`, '无法检查远程模型目录'],
  ] as const;

  it.each(cases)('explains %s and opens the picker without sending', async (reason, expected) => {
    const i18n = createInstance();
    await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
    const error = remoteErrorMessageForBanner(new Error(prefix + reason));
    const choose = vi.fn();
    const retry = vi.fn();
    const props = { modelId: current, pendingModelId: target, onReselectFailedModel: choose };
    const banner = (inputNotDispatched: boolean, pendingModelId?: string) => <I18nextProvider i18n={i18n}>
      <ErrorBanner {...props} pendingModelId={pendingModelId} error={error} agentKind="cc"
        inputNotDispatched={inputNotDispatched} queuedSendRecovery={inputNotDispatched} retryText="original" onRetry={retry} />
    </I18nextProvider>;
    const { container, rerender } = render(banner(true, target));
    for (const dispatched of [false, true]) {
      rerender(banner(!dispatched, target));
      expect(container.textContent).toContain(expected);
      expect(container.textContent).toContain(`${current} → ${target}`);
      expect(container.textContent).not.toContain('Cannot switch');
      fireEvent.click(screen.getByRole('button', { name: zhCN.chat.forkRecovery.selectModel }));
    }
    expect(choose).toHaveBeenCalledTimes(2);
    expect(retry).not.toHaveBeenCalled();
    for (const pending of ['replacement', undefined]) {
      rerender(banner(true, pending));
      expect(container.textContent).not.toContain(target);
      expect(container.textContent).toContain(expected);
    }
    fireEvent.click(screen.getByTitle(zhCN.chat.errorBanner.retryTitle));
    expect(retry).toHaveBeenCalledWith('original');
    rerender(<I18nextProvider i18n={i18n}>
      <ErrorTailErrorBanner {...props} errorText={`Error invoking remote method 'maker:send': Error: ${error}`}
        onContinue={retry} onDismiss={vi.fn()} />
    </I18nextProvider>);
    expect(container.textContent).toContain(expected);
    expect(container.textContent).toContain(`${current} → ${target}`);
    rerender(<I18nextProvider i18n={i18n}>
      <ErrorMessageCard message={error} onReselectFailedModel={choose} />
    </I18nextProvider>);
    expect(container.textContent).toContain(expected);
    expect(container.textContent).not.toContain(target);
    fireEvent.click(screen.getByRole('button', { name: zhCN.chat.forkRecovery.selectModel }));
    expect(choose).toHaveBeenCalledTimes(3);
  });

  it('identifies the task host and model supplier in live and tail errors using the current directory', async () => {
    const i18n = createInstance();
    await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
    const devices = [
      { deviceId: 'self', isSelf: true, online: true, appVersion: '0.1.190' },
      { deviceId: 'linux', online: true, appVersion: '0.1.198' },
      { deviceId: 'windows', online: true, appVersion: '0.1.192' },
    ] as DeviceLinkDeviceView[];
    const read = vi.spyOn(directory, 'readDeviceLinkDeviceList').mockReturnValue(devices);
    try {
      const error = prefix + cases[0][0];
      const props = { agentDeviceId: 'linux', modelId: current, pendingModelId: target };
      const banner = (deviceLinkDeviceId?: string) => <I18nextProvider i18n={i18n}>
        <ErrorBanner {...props} deviceLinkDeviceId={deviceLinkDeviceId} error={error} onRetry={vi.fn()} />
      </I18nextProvider>;
      const { container, rerender } = render(banner('windows'));
      expect(container.textContent).toContain('任务电脑 0.1.192，模型供应电脑 0.1.198');
      expect(container.textContent).not.toContain('0.1.190');
      rerender(<I18nextProvider i18n={i18n}>
        <ErrorTailErrorBanner {...props} errorText={error} onContinue={vi.fn()} onDismiss={vi.fn()} />
      </I18nextProvider>);
      expect(container.textContent).toContain('任务电脑 0.1.190，模型供应电脑 0.1.198');
      devices[1]!.online = false;
      rerender(banner('windows'));
      expect(container.textContent).not.toContain('0.1.198');
      expect(container.textContent).toContain(cases[0][1]);
      devices[1]!.online = true;
      rerender(banner('missing'));
      expect(container.textContent).not.toContain('0.1.198');
    } finally {
      read.mockRestore();
    }
  });

  it('keeps old and redacted refusals actionable without treating unrelated errors as window failures', async () => {
    const i18n = createInstance();
    await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
    const banner = (error: string) => <I18nextProvider i18n={i18n}>
      <ErrorBanner error={error} onReselectFailedModel={vi.fn()} onRetry={vi.fn()} />
    </I18nextProvider>;
    const { container, rerender } = render(banner('[PRECONDITION_FAILED] target context window could not be verified; runtime selection was not changed'));
    expect(container.textContent).toContain('无法核实目标型号的窗口大小');
    rerender(banner(prefix.replace(target, '[redacted]') + cases[0][0]));
    expect(container.textContent).toContain('远程模型目录已过期');
    expect(container.textContent).not.toContain('[redacted]');
    for (const error of ['[PRECONDITION_FAILED] Pi final context window on the execution computer could not be verified; runtime selection was not changed',
      '[INTERNAL] ' + prefix + cases[0][0], prefix + cases[0][0] + ' Other error.']) {
      rerender(banner(error));
      expect(screen.queryByText(zhCN.chat.forkRecovery.selectModel)).toBeNull();
    }
  });
});

it.each([
  'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN', 'MODEL_CONTEXT_USAGE_UNKNOWN',
] as const)('offers model selection and localized guidance for %s', async code => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const error = `[${code}] The context cannot be verified`;
  const retry = vi.fn();
  const choose = vi.fn();
  const banner = (onReselectFailedModel?: () => void) => <I18nextProvider i18n={i18n}>
    <ErrorBanner error={error} agentKind="pi" inputNotDispatched queuedSendRecovery retryText="original" onRetry={retry} onReselectFailedModel={onReselectFailedModel} />
  </I18nextProvider>;
  const { rerender } = render(banner(choose));
  expect(screen.getByText(zhCN.ipcError[code])).toBeTruthy();
  if (code === 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN') {
    expect(screen.queryByTitle(zhCN.chat.errorBanner.retryTitle)).toBeNull();
  } else {
    expect(screen.getByTitle(zhCN.chat.errorBanner.retryTitle)).toBeTruthy();
  }
  fireEvent.click(screen.getByRole('button', { name: zhCN.chat.forkRecovery.selectModel }));
  expect(choose).toHaveBeenCalledOnce();
  expect(retry).not.toHaveBeenCalled();
  if (code === 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN') rerender(banner());
  fireEvent.click(screen.getByTitle(zhCN.chat.errorBanner.retryTitle));
  expect(retry).toHaveBeenCalledWith('original');
  rerender(<I18nextProvider i18n={i18n}><ErrorMessageCard message={error} /></I18nextProvider>);
  expect(screen.getByText(zhCN.ipcError[code])).toBeTruthy();
});

const reselectModelCopy: Record<(typeof SUPPORTED_LOCALES)[number], string> = {
  en: 'select the model again', 'zh-CN': '再重新选择该模型', 'zh-TW': '再重新選擇該模型',
  ja: 'モデルを選び直してください', ko: '모델을 다시 선택하세요', es: 'vuelve a seleccionar el modelo',
  fr: 'Sélectionnez ensuite à nouveau le modèle', de: 'Wähle das Modell dann erneut',
  'pt-PT': 'selecione novamente o modelo', 'pt-BR': 'selecione o modelo novamente', id: 'pilih kembali modelnya',
  'zh-Hant-x-lzh': '再擇該模型', 'zh-Hans-x-lzh': '再择该模型',
};
it.each(SUPPORTED_LOCALES)('asks to select the model again after setting its window in %s', locale => {
  const catalog = locales[locale];
  const custom = catalog.newChat.chatInput.modelWindowUnknown.custom;
  expect(catalog.ipcError.MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN).toContain(reselectModelCopy[locale]);
  expect(custom).toContain(reselectModelCopy[locale]);
  expect(custom).not.toMatch(/重试|重試|再试|再試|再試行|다시 시도|retry|versuche es|intentarlo|réessayez|tente novamente|coba lagi/i);
});

const connectionComputerCopy: Record<(typeof SUPPORTED_LOCALES)[number], string> = {
  en: 'on the computer where its connection is configured',
  'zh-CN': '在配置该连接的电脑上',
  'zh-TW': '在設定該連線的電腦上',
  'zh-Hans-x-lzh': '于设此连接之机',
  'zh-Hant-x-lzh': '於設此連接之機',
  ja: 'この接続を設定したコンピューターで',
  ko: '이 연결을 설정한 컴퓨터에서',
  de: 'auf dem Computer, auf dem die Verbindung eingerichtet ist',
  es: 'en la computadora donde está configurada la conexión',
  fr: "sur l'ordinateur où la connexion est configurée",
  'pt-BR': 'no computador onde a conexão está configurada',
  'pt-PT': 'no computador onde a ligação está configurada',
  id: 'di komputer tempat koneksinya dikonfigurasi',
};
it.each(SUPPORTED_LOCALES)('names the computer that holds the connection, not the one running the task, in %s', locale => {
  const catalog = locales[locale];
  for (const copy of [catalog.ipcError.MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN, catalog.newChat.chatInput.modelWindowUnknown.custom]) {
    expect(copy.toLowerCase()).toContain(connectionComputerCopy[locale].toLowerCase());
    expect(copy).not.toContain('SSH');
  }
});

it.each(SUPPORTED_LOCALES)('names the exact setting for an unverified custom model window in %s', async locale => {
  const catalog = locales[locale];
  const i18n = createInstance();
  await i18n.init({ lng: locale, resources: { [locale]: { translation: catalog } }, interpolation: { escapeValue: false } });
  const { advanced } = catalog.settings.providers.models;
  const detail = 'Pi final context window could not be verified (target-window-unverified: target model fixture-route/fixture-model has no verified context window)';
  const wrapped = `Error invoking remote method 'maker:set-model': Error: [MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN] ${detail}`;
  const surfaces = (error: string) => [
    <ErrorBanner error={error} agentKind="pi" inputNotDispatched onRetry={vi.fn()} onReselectFailedModel={vi.fn()} />,
    <ErrorMessageCard message={error} />,
  ];
  for (const error of [`[MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN] ${detail}`, wrapped]) {
    for (const surface of surfaces(error)) {
      const { container, unmount } = render(<I18nextProvider i18n={i18n}>{surface}</I18nextProvider>);
      for (const label of [catalog.settings.title, catalog.settings.tabs.providers, advanced.open, advanced.contextLimit]) {
        expect(container.textContent).toContain(label);
      }
      expect(container.innerHTML).not.toContain('fixture-');
      unmount();
    }
  }
  for (const error of [
    `[PRECONDITION_FAILED] ${detail}`,
    `[INTERNAL] MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN ${detail}`,
    `The service mentioned [MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN] ${detail}`,
    '[MODEL_WINDOW_CURRENT_CONTEXT_UNKNOWN] missing',
  ]) {
    for (const surface of surfaces(error)) {
      const { container, unmount } = render(<I18nextProvider i18n={i18n}>{surface}</I18nextProvider>);
      expect(container.textContent).not.toContain(catalog.ipcError.MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN);
      unmount();
    }
  }
  const custom = i18n.t('newChat.chatInput.modelWindowUnknown.custom', { model: 'Fixture Model', provider: 'Fixture Provider' });
  for (const label of ['Fixture Model', 'Fixture Provider', advanced.open, advanced.contextLimit]) expect(custom).toContain(label);
});

it.each([
  [undefined, zhCN.chat.errorBanner.upstreamServerError],
  ['openai', zhCN.chat.errorBanner.upstreamServerErrorWithProvider.replace('{{provider}}', 'OpenAI')],
] as const)('localizes a confirmed upstream server error and allows retry on both surfaces (%s)', async (providerId, expected) => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const message = 'The upstream model service returned a server error.';
  const reason = 'upstream-server-error';
  const retryBanner = vi.fn();
  const retryCard = vi.fn();
  const { rerender } = render(<I18nextProvider i18n={i18n}>
    <ErrorBanner error={message} errorReason={reason} agentKind="codex" providerId={providerId}
      retryText="original" onRetry={retryBanner} />
  </I18nextProvider>);
  expect(screen.getByText(expected)).toBeTruthy();
  fireEvent.click(screen.getByTitle(zhCN.chat.errorBanner.retryTitle));
  expect(retryBanner).toHaveBeenCalledWith('original');

  rerender(<I18nextProvider i18n={i18n}>
    <ErrorMessageCard message={message} reason={reason} providerId={providerId} onRetry={retryCard} />
  </I18nextProvider>);
  expect(screen.getByText(expected)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: zhCN.chat.errorBanner.retry }));
  expect(retryCard).toHaveBeenCalledOnce();
});

const upstream550 = zhCN.chat.errorBanner.upstreamStatusError.replace('{{status}}', '550');
it.each([
  ['550 status code (no body)', upstream550],
  ['ordinary failure mentioning 550 status code (no body)', upstream550],
  ['provider-rejected-before-dispatch: Provider rejected the Session send before dispatch: SEND/task/send',
    zhCN.chat.errorBanner.messageNotSent],
])('names the upstream 5xx status and keeps the dispatch refusal (%s)', async (message, expected) => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const { rerender } = render(<I18nextProvider i18n={i18n}>
    <ErrorBanner error={message} agentKind="pi" onRetry={vi.fn()} />
  </I18nextProvider>);
  expect(screen.getByText(expected)).toBeTruthy();
  rerender(<I18nextProvider i18n={i18n}>
    <ErrorMessageCard message={message} />
  </I18nextProvider>);
  expect(screen.getByText(expected)).toBeTruthy();
});

const cleanupFailure = 'Codex runtime cleanup failed: app-server exit was not confirmed after SIGKILL';
it.each(['cc', 'codex', 'pi', 'acp'] as const)('uses dispatch state for an unsent %s input', async agentKind => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const retry = vi.fn();
  const error = '[REHYDRATE_FAILED] Could not complete the project operation.';
  const banner = (inputNotDispatched: boolean) => <I18nextProvider i18n={i18n}>
    <ErrorBanner error={error} agentKind={agentKind} inputNotDispatched={inputNotDispatched}
      retryText="original input" getRecoveryClientId={() => 'original-client'} onRetry={retry} />
  </I18nextProvider>;
  const { rerender } = render(banner(true));
  expect(screen.getByText(zhCN.chat.errorBanner.messageNotSent)).toBeTruthy();
  expect(screen.queryByText(zhCN.chat.errorBanner.replyFailed)).toBeNull();
  fireEvent.click(screen.getByTitle(zhCN.chat.errorBanner.retryTitle));
  expect(retry).toHaveBeenCalledExactlyOnceWith('original input', 'original-client');
  rerender(banner(false));
  expect(screen.getByText(zhCN.chat.errorBanner.replyFailed)).toBeTruthy();
  expect(screen.queryByText(zhCN.chat.errorBanner.messageNotSent)).toBeNull();
});
const remoteFailure = 'LAZY_CREATE_FAILED: [REMOTE_AGENT_UNAVAILABLE] not online within 1500ms';
it.each([
  [remoteFailure, 'other-computer', true],
  [remoteFailure, 'other-computer', false],
  [cleanupFailure, undefined, true],
  [cleanupFailure, undefined, false],
] as const)('describes the original input only for a queue-head retry (%s, %s, %s)', async (error, agentDeviceId, queuedSendRecovery) => {
  const i18n = createInstance();
  await i18n.init({ lng: 'en', resources: { en: { translation: en } } });
  const retry = vi.fn();
  render(<I18nextProvider i18n={i18n}>
    <ErrorBanner error={error}
      agentKind="codex" agentDeviceId={agentDeviceId} queuedSendRecovery={queuedSendRecovery}
      retryText="original input" onRetry={retry} />
  </I18nextProvider>);
  const hint = screen.queryByText('Your message wasn’t sent. Select Retry to send it as is. Sending a new message will replace it.');
  expect(Boolean(hint)).toBe(queuedSendRecovery);
  if (error === cleanupFailure) {
    expect(screen.getByText(queuedSendRecovery ? en.newChat.pendingQueue.queued : en.chat.errorBanner.replyFailed)).toBeTruthy();
  }
  fireEvent.click(screen.getByRole('button', { name: en.chat.errorBanner.retry }));
  expect(retry).toHaveBeenCalledExactlyOnceWith('original input');
});

it.each([
  ['invalid configuration: invalid transport\nin `mcp_servers.fb0124_fixture`', 'mcp_servers.fb0124_fixture'],
  ['codex app-server thread/resume error -32600: failed to load configuration: /fixture/project/.codex/config.toml:1:1: invalid transport', '.codex/config.toml:1:1: invalid transport'],
  ['Error: codex app-server thread/resume error -32600: This chat uses model provider “custom”, which is no longer configured. Restore this provider’s configuration to continue.',
    'This chat uses model provider “custom”, which is no longer configured. Restore this provider’s configuration to continue.'],
])('reports a definite Codex configuration failure and retries the retained input (%s)', async (cause, detail) => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const retry = vi.fn();
  const error = `LAZY_CREATE_FAILED: Failed to resume Codex thread: ${cause}\nAuthorization: Bearer synthetic-fixture-secret`;
  render(<I18nextProvider i18n={i18n}>
    <ErrorBanner error={error} agentKind="codex" queuedSendRecovery inputNotDispatched
      retryText="原消息" getRecoveryClientId={() => 'original-client'} onRetry={retry} />
  </I18nextProvider>);
  expect(screen.getByText(zhCN.chat.errorBanner.messageNotSent)).toBeTruthy();
  expect(screen.queryByText(zhCN.newChat.pendingQueue.queued)).toBeNull();
  expect(screen.getByText(zhCN.chat.errorBanner.queuedSendRecovery)).toBeTruthy();
  fireEvent.click(screen.getByText(zhCN.chat.errorBanner.networkShowRaw));
  expect(screen.getByText(text => text.includes(detail))).toBeTruthy();
  expect(screen.queryByText(/synthetic-fixture-secret/)).toBeNull();
  fireEvent.click(screen.getByTitle(zhCN.chat.errorBanner.retryTitle));
  expect(retry).toHaveBeenCalledExactlyOnceWith('原消息', 'original-client');
});

it.each([
  ['codex', undefined, true],
  ['cc', undefined, true],
  ['pi', undefined, true],
  ['acp', undefined, true],
  ['codex', 'other-computer', true],
  ['codex', undefined, false],
] as const)('reports missing working directory instead of Queued (%s, %s, %s)', async (agentKind, agentDeviceId, queuedSendRecovery) => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const retry = vi.fn();
  const error = 'WORKDIR_MISSING: working directory is missing for session s1';
  render(<I18nextProvider i18n={i18n}>
    <ErrorBanner error={error} agentKind={agentKind} agentDeviceId={agentDeviceId}
      queuedSendRecovery={queuedSendRecovery} inputNotDispatched={queuedSendRecovery}
      retryText="原消息" getRecoveryClientId={() => 'original-client'} onRetry={retry} />
  </I18nextProvider>);
  expect(screen.getByText(zhCN.chat.errorBanner.workdirMissing)).toBeTruthy();
  expect(screen.queryByText(zhCN.newChat.pendingQueue.queued)).toBeNull();
  expect(screen.queryByText(zhCN.chat.errorBanner.messageNotSent)).toBeNull();
  expect(screen.getByText(
    queuedSendRecovery
      ? zhCN.chat.errorBanner.workdirMissingQueuedRecovery
      : zhCN.chat.errorBanner.workdirMissingRecovery,
  )).toBeTruthy();
  fireEvent.click(screen.getByText(zhCN.chat.errorBanner.networkShowRaw));
  expect(screen.getByText(text => text.includes('WORKDIR_MISSING'))).toBeTruthy();
  fireEvent.click(screen.getByTitle(zhCN.chat.errorBanner.retryTitle));
  expect(retry).toHaveBeenCalledExactlyOnceWith('原消息', 'original-client');
});

it('shows the context-full notice on a skipped short input', async () => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const { container } = render(<I18nextProvider i18n={i18n}><MemoryRouter><Tooltip.Provider>
    <UserMessage pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} workingDir="" content="继续"
      inputNotice="oversized-input-skipped" />
  </Tooltip.Provider></MemoryRouter></I18nextProvider>);
  expect(screen.getByText('继续')).toBeTruthy();
  const notice = container.querySelectorAll('[data-input-notice]');
  expect(notice).toHaveLength(1);
  expect(notice[0].textContent).toBe('上下文已满，这条消息未能处理。后面的消息会继续按顺序处理。');
});

it('hides non-mismatch dispatchRoute on UserMessage and shows readable plugin names only on fallback mismatch', async () => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const normal = render(<I18nextProvider i18n={i18n}><MemoryRouter><Tooltip.Provider>
    <UserMessage pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} workingDir="" content="普通消息"
      dispatchRoute={{ agentKind: 'acp', model: 'gemini-4-neon', providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy', agentDeviceId: null }} />
  </Tooltip.Provider></MemoryRouter></I18nextProvider>);
  expect(normal.container.textContent).toBe('普通消息');
  expect(normal.container.textContent).not.toContain('插件引擎');
  expect(normal.container.textContent).not.toContain('acp-plugin:');
  normal.unmount();

  const fallback = render(<I18nextProvider i18n={i18n}><MemoryRouter><Tooltip.Provider>
    <UserMessage pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} workingDir="" content="回退消息"
      dispatchRoute={{
        agentKind: 'acp', model: 'gemini-4-neon', providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
        agentDeviceId: null, engineName: 'Antigravity',
        selected: { agentKind: 'codex', model: 'gpt-6-astra', providerId: 'openai', agentDeviceId: null },
        switchError: '[DEVICE_LINK_TIMEOUT] Target preparation timed out',
      }} />
  </Tooltip.Provider></MemoryRouter></I18nextProvider>);
  expect(fallback.container.textContent).toContain('本次使用 Antigravity · gemini-4-neon，Codex · openai · gpt-6-astra 尚未就绪');
  expect(fallback.container.textContent).not.toContain('acp-plugin:');
});

it.each(['live', 'history'] as const)('reports a clean Codex transport exit as an interruption in %s', async surface => {
  const i18n = createInstance();
  await i18n.init({ lng: 'en', resources: { en: { translation: en } } });
  const message = 'app-server force-retired: transport error: codex app-server transport closed: child exited (exit code=0)';
  const reason = 'app-server-force-retired';
  const retry = vi.fn();
  render(<I18nextProvider i18n={i18n}>{surface === 'live'
    ? <ErrorBanner error={message} errorReason={reason} agentKind="codex" retryText="continue" onRetry={retry} />
    : <ErrorMessageCard message={message} reason={reason} />}</I18nextProvider>);
  expect(screen.getByText('The connection to Codex was lost. The current request was interrupted. You can continue in this session.')).toBeTruthy();
  if (surface === 'live') {
    fireEvent.click(screen.getByRole('button', { name: en.chat.errorBanner.retry }));
    expect(retry).toHaveBeenCalledOnce();
  }
});

it.each(['live', 'history', 'unclassified'] as const)('attributes a send preparation deadline in %s', async surface => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const raw = 'Snapshot operation deadline exceeded';
  const message = surface === 'unclassified'
    ? raw
    : `[SNAPSHOT_DISPATCH_INTENT_TIMEOUT] ${raw} before confirming the send record. The message was not sent.`;
  const retry = vi.fn();
  render(<I18nextProvider i18n={i18n}>{surface === 'history'
    ? <ErrorMessageCard message={message} />
    : <ErrorBanner error={message} agentKind="codex" retryText="原消息" onRetry={retry} />}</I18nextProvider>);
  expect(screen.getByText(surface === 'unclassified'
    ? zhCN.chat.errorBanner.replyFailed
    : '未发送消息，Cindy 未能及时确认安全记录')).toBeTruthy();
  if (surface === 'live') {
    fireEvent.click(screen.getByRole('button', { name: zhCN.chat.errorBanner.retry }));
    expect(retry).toHaveBeenCalledWith('原消息');
  }
});

it.each(['live', 'history'] as const)('names the upstream status in %s', async surface => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const message = '550 status code (no body)';
  const retry = vi.fn();
  render(<I18nextProvider i18n={i18n}>{surface === 'history'
    ? <ErrorMessageCard message={message} />
    : <ErrorBanner error={message} agentKind="pi" retryText="原消息" onRetry={retry} />}</I18nextProvider>);
  expect(screen.getByText('模型供应商服务返回异常（HTTP 550），本次回复未完成。')).toBeTruthy();
});

it.each(['live', 'history'] as const)('explains a refused Pi history read in %s', async surface => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const message = 'provider-rejected-before-dispatch: [PI_RETRY_HISTORY_UNAVAILABLE] Your message was not sent. Pi could not read the history needed to send it (status 550). You can retry, or continue in a new task.';
  const retry = vi.fn();
  render(<I18nextProvider i18n={i18n}>{surface === 'history'
    ? <ErrorMessageCard message={message} />
    : <ErrorBanner error={message} agentKind="pi" retryText="原消息" onRetry={retry} />}</I18nextProvider>);
  expect(screen.getByText(zhCN.chat.errorBanner.piRetryHistoryUnavailable)).toBeTruthy();
});

it.each([
  ['live', 'PI_RETRY_CONTEXT_UNAVAILABLE', 'piRetryContextUnavailable'],
  ['history', 'PI_RETRY_CONTEXT_UNAVAILABLE', 'piRetryContextUnavailable'],
  ['live', 'PI_RETRY_CONTEXT_COMPACTION_NOOP', 'piRetryContextCompactionNoop'],
  ['history', 'PI_RETRY_CONTEXT_COMPACTION_NOOP', 'piRetryContextCompactionNoop'],
] as const)('explains a refused Pi retry in %s (%s)', async (surface, code, key) => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const message = `provider-rejected-before-dispatch: [${code}] Your message was not sent.`;
  const retry = vi.fn();
  render(<I18nextProvider i18n={i18n}>{surface === 'history'
    ? <ErrorMessageCard message={message} />
    : <ErrorBanner error={message} agentKind="pi" retryText="原消息" onRetry={retry} />}</I18nextProvider>);
  expect(screen.getByText(zhCN.chat.errorBanner[key])).toBeTruthy();
});

it.each([
  ['live', '[SHARED_TURN_BUSY] Your message was not sent. The computer running the Agent is still handling the previous message. Try again in a moment.', 'sharedTurnBusy'],
  ['history', '[SHARED_TURN_STOPPED] Your message was not sent. The computer running the Agent stopped this turn before it started.', 'sharedTurnStopped'],
] as const)('explains a shared host refusal in %s', async (surface, outcomeMessage, key) => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const message = `provider-rejected-before-dispatch: ${outcomeMessage}`;
  render(<I18nextProvider i18n={i18n}>{surface === 'history'
    ? <ErrorMessageCard message={message} />
    : <ErrorBanner error={message} agentKind="codex" retryText="原消息" onRetry={vi.fn()} />}</I18nextProvider>);
  expect(screen.getByText(zhCN.chat.errorBanner[key])).toBeTruthy();
});

it.each(['live', 'history'] as const)('keeps a refused Pi history read ahead of broad matchers in %s', async surface => {
  for (const status of ['502', '503', '504', '529', '500', '413']) {
    const i18n = createInstance();
    await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
    const message = `provider-rejected-before-dispatch: [PI_RETRY_HISTORY_UNAVAILABLE] Your message was not sent. Pi could not read the history needed to send it (status ${status}). You can retry, or continue in a new task.`;
    const retry = vi.fn();
    const { unmount } = render(<I18nextProvider i18n={i18n}>{surface === 'history'
      ? <ErrorMessageCard message={message} />
      : <ErrorBanner error={message} agentKind="pi" retryText="原消息" onRetry={retry} />}</I18nextProvider>);
    expect(screen.getByText(zhCN.chat.errorBanner.piRetryHistoryUnavailable, { ignore: 'style,script' })).toBeTruthy();
    expect(screen.queryByText(zhCN.chat.errorBanner.networkUnreachable)).toBeNull();
    expect(screen.queryByText(zhCN.chat.errorBanner.overloadBusy)).toBeNull();
    expect(screen.queryByText(/服务返回异常/)).toBeNull();
    unmount();
  }
});

it.each(['live', 'tail', 'history'] as const)('keeps silent-stop %s copy neutral and preserves cause details', async surface => {
  const i18n = createInstance();
  await i18n.init({ lng: 'en', resources: { en: { translation: en } } });
  const message = '检测到空响应，自动续跑已暂停。自动续跑请求未派发。\nsilentStopFailureCause=dispatch-not-accepted';
  const state = handleStreamEvent({ ...EMPTY_SESSION_STATE, isStreaming: true }, {
    sessionId: 'silent-copy', type: 'error',
    data: { message, isTerminal: true, reason: 'silent-stop-exhausted', silentStopFailureCause: 'dispatch-not-accepted' },
  } as Parameters<typeof handleStreamEvent>[1]);
  expect(state.error).toBe(message);
  const diagnose = vi.fn();
  render(<I18nextProvider i18n={i18n}>{surface === 'live'
    ? <ErrorBanner error={state.error!} errorReason={state.errorReason} onRetry={vi.fn()} onSilentStopContinue={vi.fn()} onDiagnose={diagnose} />
    : surface === 'tail'
      ? <ErrorTailErrorBanner errorText={message} errorReason="silent-stop-exhausted" onContinue={vi.fn()} onDismiss={vi.fn()} onDiagnose={diagnose} />
      : <ErrorMessageCard message={message} reason="silent-stop-exhausted" onDiagnose={diagnose} />}</I18nextProvider>);
  expect(screen.getByText('An empty response was detected. Automatic continuation is paused.')).toBeTruthy();
  expect(screen.queryByText(/dispatch-not-accepted/)).toBeNull();
  fireEvent.click(screen.getByText(en.chat.errorBanner.networkShowRaw));
  expect(screen.getByText(/silentStopFailureCause=dispatch-not-accepted/)).toBeTruthy();
  fireEvent.click(screen.getByText(en.chat.errorBanner.diagnose));
  expect(diagnose).toHaveBeenCalledWith(expect.objectContaining({ details: message, reason: 'silent-stop-exhausted' }));
});

it('keeps the shared Codex account reset guidance instead of replacing it with generic budget text', async () => {
  const i18n = createInstance();
  await i18n.init({ lng: 'en', resources: { en: { translation: en } } });
  render(<I18nextProvider i18n={i18n}><ErrorBanner error='429 usage_limit: usage limit reached'
    agentKind="codex" agentDeviceId="share:one" onRetry={vi.fn()} onChooseComputer={vi.fn()}
    usageLimitRecovery={{ isAccountUsageLimit: true, resetAtMs: Date.now() + 60_000 }} /></I18nextProvider>);
  expect(screen.queryByText(en.sharedTaskRecovery.reason.budget)).toBeNull();
  expect(screen.queryByRole('button', { name: en.sharedTaskRecovery.choose })).toBeNull();
});

it.each([['DEVICE_OFFLINE', 'offline'], ['TIMEOUT', 'timeout']] as const)(
  'distinguishes terminal runtime %s from an unknown allocation failure', async (code, reason) => {
    const i18n = createInstance();
    await i18n.init({ lng: 'en', resources: { en: { translation: en } } });
    render(<I18nextProvider i18n={i18n}><ErrorBanner error={`[${code}] runtime probe failed`}
      agentDeviceId="share:one" onRetry={vi.fn()} onChooseComputer={vi.fn()} /></I18nextProvider>);
    expect(screen.getByText(en.sharedTaskRecovery.reason[reason])).toBeTruthy();
  },
);

describe('an ended remote run', () => {
  let ended: string;
  let manual: string;
  let shareChanged: string;
  beforeAll(async () => {
    const native = await remoteInterruption('native');
    const manualEnd = await remoteInterruption('manual');
    const shareEnd = await remoteInterruption('shared-permission-changed');
    expect([native.reason, manualEnd.reason, shareEnd.reason])
      .toEqual([REMOTE_RUN_ENDED_REASON, REMOTE_RUN_MANUAL_RECOVERY_REASON, REMOTE_RUN_MANUAL_RECOVERY_REASON]);
    [ended, manual, shareChanged] = [native.message, manualEnd.message, shareEnd.message];
  });
  const wait = { expiresAt: Date.now() + 60_000, reason: 'remote-device' as const };

  async function show(node: ReactNode, locale: keyof typeof locales = 'zh-CN') {
    const i18n = createInstance();
    await i18n.init({ lng: locale, resources: { [locale]: { translation: locales[locale] } }, interpolation: { escapeValue: false } });
    return render(<I18nextProvider i18n={i18n}>{node}</I18nextProvider>);
  }

  it.each([
    ['share:one', undefined], ['own-computer', undefined], ['share:one', 'controlled-desktop'],
  ])('says the run was interrupted and is waiting to resume (executor %s, controlled %s)', async (agentDeviceId, deviceLinkDeviceId) => {
    await show(<ErrorBanner error={ended} errorReason={REMOTE_RUN_ENDED_REASON} agentDeviceId={agentDeviceId}
      deviceLinkDeviceId={deviceLinkDeviceId} networkRecoveryWait={wait} onCancelUsageLimitWait={vi.fn()} onRetry={vi.fn()} />);
    expect(screen.getByText(zhCN.chat.errorBanner.remoteRunWaiting)).toBeTruthy();
    expect(screen.queryByText(zhCN.sharedTaskRecovery.reason.unknown)).toBeNull();
    expect(screen.queryByText(zhCN.chat.remoteError.REMOTE_AGENT_UNAVAILABLE)).toBeNull();
    expect(screen.getByText(zhCN.chat.errorBanner.networkRecoveryRemoteDeviceAutoContinue)).toBeTruthy();
    fireEvent.click(screen.getByText(zhCN.chat.errorBanner.networkShowRaw));
    expect(screen.getByText(ended)).toBeTruthy();
  });

  it.each(['share:one', 'own-computer'])('never promises automatic recovery without a live wait (%s)', async agentDeviceId => {
    const choose = vi.fn();
    const h = await show(<ErrorBanner error={ended} errorReason={REMOTE_RUN_ENDED_REASON} agentDeviceId={agentDeviceId}
      onChooseComputer={choose} onRetry={vi.fn()} />);
    expect(screen.getByText(zhCN.chat.errorBanner.remoteRunEnded)).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: zhCN.sharedTaskRecovery.choose })).toHaveLength(agentDeviceId === 'share:one' ? 1 : 0);
    h.unmount();
    await show(<ErrorBanner error={manual} errorReason={REMOTE_RUN_MANUAL_RECOVERY_REASON} agentDeviceId={agentDeviceId}
      onChooseComputer={choose} onRetry={vi.fn()} />);
    expect(screen.getByText(zhCN.chat.errorBanner.remoteRunManual)).toBeTruthy();
  });

  it.each([[REMOTE_RUN_ENDED_REASON, 'remoteRunEnded'], [REMOTE_RUN_MANUAL_RECOVERY_REASON, 'remoteRunManual']] as const)(
    'keeps the reason in the restored banner and history for %s', async (reason, key) => {
      const message = redactSensitiveText(reason === REMOTE_RUN_ENDED_REASON ? ended : manual);
      const h = await show(<ErrorTailErrorBanner errorText={remoteErrorMessageForBanner(message)} errorReason={reason} agentDeviceId="share:one"
        onContinue={vi.fn()} onDismiss={vi.fn()} />);
      expect(screen.getByText(zhCN.chat.errorBanner[key])).toBeTruthy();
      h.unmount();
      await show(<ErrorMessageCard message={message} reason={reason} />);
      expect(screen.getByText(zhCN.chat.errorBanner[key])).toBeTruthy();
    },
  );

  it('keeps the unknown explanation when the reason does not say the run ended', async () => {
    await show(<ErrorBanner error="[REMOTE_AGENT_UNAVAILABLE] The agent on the other computer stopped (read-failed)."
      errorReason="remote_agent_closed" agentDeviceId="share:one" networkRecoveryWait={wait} onRetry={vi.fn()} />);
    expect(screen.getByText(zhCN.sharedTaskRecovery.reason.unknown)).toBeTruthy();
  });

  it.each(['live', 'tail', 'history'] as const)('keeps the changed-share guidance in the %s error', async surface => {
    const message = shareChanged;
    const reason = REMOTE_RUN_MANUAL_RECOVERY_REASON;
    await show(surface === 'live' ? <ErrorBanner error={message} errorReason={reason} agentDeviceId="share:one" onRetry={vi.fn()} />
      : surface === 'tail' ? <ErrorTailErrorBanner errorText={message} errorReason={reason} agentDeviceId="share:one" onContinue={vi.fn()} onDismiss={vi.fn()} />
      : <ErrorMessageCard message={message} reason={reason} />);
    expect(screen.getByText(zhCN.chat.remoteError.REMOTE_AGENT_SHARE_UNAVAILABLE)).toBeTruthy();
    expect(screen.queryByText(zhCN.chat.errorBanner.remoteRunManual)).toBeNull();
  });

  it('keeps the reason from the live stream event to the banner', async () => {
    const state = handleStreamEvent({ ...EMPTY_SESSION_STATE, isStreaming: true }, {
      sessionId: 'remote', source: 'codex', type: 'error',
      data: { message: ended, reason: REMOTE_RUN_ENDED_REASON, isTerminal: true },
    } as Parameters<typeof handleStreamEvent>[1]);
    await show(<ErrorBanner error={state.error!} errorReason={state.errorReason} agentDeviceId="share:one" onRetry={vi.fn()} />);
    expect(screen.getByText(zhCN.chat.errorBanner.remoteRunEnded)).toBeTruthy();
  });

  it('explains a manual interruption that ended without its own error message', async () => {
    await show(<ErrorBanner error="Session event loop stopped unexpectedly without a terminal event"
      errorReason={REMOTE_RUN_MANUAL_RECOVERY_REASON} agentDeviceId="share:one" onRetry={vi.fn()} />);
    expect(screen.getByText(zhCN.chat.errorBanner.remoteRunManual)).toBeTruthy();
  });

  it.each([
    ['waiting', undefined],
    ['failed', 'The original remote run failed.'],
    ['cancelled', 'The original remote run was cancelled.'],
    ['unresolved-request', 'A request from the original remote run could not be recovered. Check the other computer before continuing manually.'],
    ['completed', true],
  ] as const)('keeps the original notice while an earlier run is read back: %s', async (_outcome, settled) => {
    const sessionId = 'read-back';
    const coordinator = new AgentInputCoordinator({
      emitProjection: () => {}, isTurnRunning: () => false, hasPendingInteraction: () => false,
      getAgentKind: () => 'codex', getSdkSessionId: async () => undefined, createUserMessage: async () => ({}) as never,
      touchUserSend: async () => undefined, sendToAgent: async () => ({ kind: 'session-dispatch', source: 'test', dispatched: true }),
      steerToAgent: async () => {}, abortSession: async () => {}, closeSessionForRebuild: async () => {},
    });
    const item: AgentInputQueuedMessage = { clientId: 'continue', text: 'continue', persistedContent: 'continue',
      model: 'gpt-5', effort: 'medium', permissionMode: 'default', workingDir: '/tmp/project',
      chatMessage: { role: 'user', content: 'continue', clientId: 'continue' },
      createOpts: { agentKind: 'codex', model: 'gpt-5', workingDir: '/tmp/project' } };
    const token = coordinator.restoreNetworkRecovery(sessionId, { kind: 'queue-head', item,
      error: 'Waiting for the remote device to reconnect', errorReason: REMOTE_RUN_ENDED_REASON }, coordinator.getGeneration(sessionId))!;
    expect(coordinator.armNetworkRecoveryWait(sessionId, token, Date.now() + 60_000, 'remote-device')).toBe(true);
    if (settled !== undefined) coordinator.discardRemoteReadRecovery(sessionId, token, settled);
    const projection = coordinator.getProjection(sessionId);
    if (settled === true) {
      expect(projection).toMatchObject({ error: null, networkRecoveryWait: null });
      return;
    }
    expect(projection).toMatchObject({ errorReason: REMOTE_RUN_ENDED_REASON,
      networkRecoveryWait: settled === undefined ? { reason: 'remote-device' } : null });
    for (const surface of ['live', 'tail', 'history'] as const) {
      const text = async (reason: string | null) => {
        const h = await show(surface === 'live' ? <ErrorBanner error={projection.error!} errorReason={reason} agentDeviceId="share:one"
          networkRecoveryWait={projection.networkRecoveryWait} onRetry={vi.fn()} />
          : surface === 'tail' ? <ErrorTailErrorBanner errorText={remoteErrorMessageForBanner(projection.error!)} errorReason={reason}
            agentDeviceId="share:one" onContinue={vi.fn()} onDismiss={vi.fn()} />
          : <ErrorMessageCard message={projection.error!} reason={reason ?? undefined} />);
        const content = h.container.textContent;
        h.unmount();
        return content;
      };
      const shown = await text(projection.errorReason ?? null);
      expect(shown).not.toContain(zhCN.chat.errorBanner.remoteRunWaiting);
      expect(shown).not.toContain(zhCN.chat.errorBanner.remoteRunEnded);
      expect(shown).toBe(await text(null));
    }
  });

  it.each(SUPPORTED_LOCALES)('translates every state in %s', async locale => {
    const copy = locales[locale].chat.errorBanner;
    const texts = [copy.remoteRunWaiting, copy.remoteRunEnded, copy.remoteRunManual];
    expect(new Set(texts).size).toBe(3);
    await show(<ErrorBanner error={ended} errorReason={REMOTE_RUN_ENDED_REASON} agentDeviceId="share:one"
      networkRecoveryWait={wait} onRetry={vi.fn()} />, locale);
    expect(screen.getByText(copy.remoteRunWaiting)).toBeTruthy();
  });
});

it('offers a route choice for confirmed shared-provider quota exhaustion without misclassifying local billing', async () => {
  const i18n = createInstance();
  await i18n.init({ lng: 'en', resources: { en: { translation: en } } });
  const choose = vi.fn();
  const error = 'insufficient_quota: You exceeded your current quota, please check your plan and billing details';
  const h = render(<I18nextProvider i18n={i18n}><ErrorBanner error={error} onRetry={vi.fn()}
    agentDeviceId="share:one" onChooseComputer={choose} /></I18nextProvider>);
  expect(screen.getByText(en.sharedTaskRecovery.reason.budget)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: en.sharedTaskRecovery.choose }));
  expect(choose).toHaveBeenCalledOnce();
  h.rerender(<I18nextProvider i18n={i18n}><ErrorBanner error={error} onRetry={vi.fn()}
    onChooseComputer={choose} /></I18nextProvider>);
  expect(screen.queryByRole('button', { name: en.sharedTaskRecovery.choose })).toBeNull();
});

it.each(['live', 'tail', 'history'] as const)('offers a computer choice for a specific %s shared-task failure', async surface => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const choose = vi.fn();
  const message = '[REMOTE_AGENT_UNAVAILABLE] [SHARED_TASK_RECOVERY_timeout] [SHARED_TASK_STAGE_executor] Shared task recovery failed';
  render(<I18nextProvider i18n={i18n}>{surface === 'live'
    ? <ErrorBanner error={message} errorReason="turn-failed" onRetry={vi.fn()} onChooseComputer={choose} />
    : surface === 'tail' ? <ErrorTailErrorBanner errorText={message} errorReason="turn-failed" onContinue={vi.fn()} onDismiss={vi.fn()} onChooseComputer={choose} />
    : <ErrorMessageCard message={message} reason="turn-failed" />}</I18nextProvider>);
  expect(screen.getByText(zhCN.sharedTaskRecovery.reason.timeout)).toBeTruthy();
  if (surface !== 'history') {
    fireEvent.click(screen.getByRole('button', { name: zhCN.sharedTaskRecovery.choose }));
    expect(choose).toHaveBeenCalledOnce();
  }
});

it.each(['thread not found', 'app-server force-retired: auth changed'])(
  'retains the specific execution failure in details: %s',
  async (error) => {
    const i18n = createInstance();
    await i18n.init({ lng: 'en', resources: { en: { translation: en } } });
    const onDiagnose = vi.fn();
    const onRetry = vi.fn();
    render(<I18nextProvider i18n={i18n}>
      <ErrorBanner agentKind="codex" error={error} onRetry={onRetry} onDiagnose={onDiagnose} />
    </I18nextProvider>);
    fireEvent.click(screen.getByText(en.chat.errorBanner.networkShowRaw));
    expect(screen.getByText(error)).toBeTruthy();
    fireEvent.click(screen.getByText(en.chat.errorBanner.diagnose));
    expect(onDiagnose).toHaveBeenCalledWith(expect.objectContaining({ details: error }));
    expect(onRetry).not.toHaveBeenCalled();
  },
);

it('keeps the preserved sdkError in live banner details and diagnosis', async () => {
  const i18n = createInstance();
  await i18n.init({ lng: 'en', resources: { en: { translation: en } } });
  const error = '400: image input exceeds the request body limit';
  const sdkError = '400 {"error":{"code":"invalid_request_error","message":"image input exceeds the request body limit","request_id":"req_22875"}}';
  const onDiagnose = vi.fn();
  render(<I18nextProvider i18n={i18n}>
    <ErrorBanner error={error} sdkError={sdkError} onRetry={vi.fn()} onDiagnose={onDiagnose} />
  </I18nextProvider>);
  fireEvent.click(screen.getByText(en.chat.errorBanner.networkShowRaw));
  expect(screen.getByText((text) => text.includes('req_22875'))).toBeTruthy();
  fireEvent.click(screen.getByText(en.chat.errorBanner.diagnose));
  expect(onDiagnose).toHaveBeenCalledWith(expect.objectContaining({ details: expect.stringContaining(sdkError) }));
});
it('offers diagnosis after expanding details with a redacted prompt for the failed session', async () => {
  const i18n = createInstance();
  await i18n.init({ lng: 'en', resources: { en: { translation: en } }, interpolation: { escapeValue: false } });
  const onDiagnose = vi.fn();
  const error = 'Unexpected provider failure; api_key=private-test-value';
  render(<I18nextProvider i18n={i18n}><ErrorBanner error={error} onRetry={vi.fn()} onDiagnose={onDiagnose} /></I18nextProvider>);
  expect(screen.queryByText(en.chat.errorBanner.diagnose)).toBeNull();
  fireEvent.click(screen.getByText(en.chat.errorBanner.networkShowRaw));
  fireEvent.click(screen.getByText(en.chat.errorBanner.diagnose));
  const prompt = buildErrorDiagnosisPrompt(i18n.t, 'cindy://session/s1', { ...onDiagnose.mock.calls[0][0], reason: 'unexpected api_key=private-reason-value' });
  expect(prompt).toContain('cindy://session/s1');
  expect(prompt).toContain(en.chat.errorBanner.replyFailed);
  expect(prompt).toContain('Unexpected provider failure');
  expect(prompt).not.toContain('private-test-value');
  expect(prompt).toContain('reason: unexpected');
  expect(prompt).not.toContain('private-reason-value');
});

it('appends the diagnosis prompt to an unsent new-task draft instead of replacing it', () => {
  const attachment = { id: 'a1', name: 'note.txt', path: '/tmp/note.txt' } as never;
  patchDraft({ workingDir: '/tmp/my-project', extraDirs: ['/tmp/extra'] });
  saveDraft(NEW_MAKER_DRAFT_KEY, { text: plainTextToTiptapDoc('我写到一半的内容'), attachments: [attachment], pendingGhostId: 'plugin-1' });
  const appendState = prefillErrorDiagnosisDraft('请帮我诊断这个错误');
  const draft = getDraft(NEW_MAKER_DRAFT_KEY)!;
  const text = JSON.stringify(draft.text);
  expect(text.indexOf('我写到一半的内容')).toBeGreaterThanOrEqual(0);
  expect(text.indexOf('请帮我诊断这个错误')).toBeGreaterThan(text.indexOf('我写到一半的内容'));
  expect(draft.attachments).toHaveLength(1);
  expect(draft.pendingGhostId).toBe('plugin-1');
  expect(getNewMakerDraft().workingDir).toBe('/tmp/my-project');
  expect(getNewMakerDraft().extraDirs).toEqual(['/tmp/extra']);
  expect(appendState).toMatchObject({
    workspacePrompt: 'dialogue',
    workspaceTargetRequest: {
      deviceId: null,
      workingDir: null,
      explicitNoProject: true,
      preserveWorkspaceIfSameDevice: true,
    },
  });
  clearDraft(NEW_MAKER_DRAFT_KEY);
  patchDraft({ workingDir: '/tmp/my-project', extraDirs: ['/tmp/extra'] });
  saveDraft(NEW_MAKER_DRAFT_KEY, { text: { type: 'doc', content: [{ type: 'paragraph' }] }, attachments: [] });
  const freshState = prefillErrorDiagnosisDraft('请帮我诊断这个错误');
  expect(freshState).toMatchObject({
    workspacePrompt: 'dialogue',
    workspaceTargetRequest: {
      deviceId: null,
      workingDir: null,
      explicitNoProject: true,
    },
  });
  expect(freshState.workspaceTargetRequest?.preserveWorkspaceIfSameDevice).toBeUndefined();
  expect(freshState.workspaceTargetRequest?.rememberDeviceWorkspace).toBeUndefined();
  clearDraft(NEW_MAKER_DRAFT_KEY);
});

describe.each(SUPPORTED_LOCALES)('error presentation in %s', locale => {
  it('builds a localized diagnosis without a task link for early execution failures', async () => {
    const i18n = createInstance();
    await i18n.init({ lng: locale, resources: { [locale]: { translation: locales[locale] } }, interpolation: { escapeValue: false } });
    const prompt = buildErrorDiagnosisPrompt(i18n.t, null, {
      message: 'Execution failed', details: 'runId: early-run; api_key=private-value',
    });
    expect(prompt).toContain('runId: early-run');
    expect(prompt).not.toMatch(/private-value|cindy:\/\/|\{\{|diagnosePromptWithoutSession/);
  });

  it('keeps the localized blocked-input fallback visible instead of a reply-failure summary', async () => {
    const i18n = createInstance();
    await i18n.init({ lng: locale, fallbackLng: 'en', resources: Object.fromEntries(Object.entries(locales).map(([lng, common]) => [lng, { translation: common }])) });
    render(<I18nextProvider i18n={i18n}><ErrorMessageCard kind="blocked-input" message={i18n.t('chat.ghostHook.blockedFallback')} /></I18nextProvider>);
    expect(screen.getByText(locales[locale].chat.ghostHook.blockedFallback)).toBeTruthy();
    expect(screen.queryByText(locales[locale].chat.errorBanner.replyFailed)).toBeNull();
    expect(screen.queryByText(locales[locale].chat.errorBanner.networkShowRaw)).toBeNull();
  });

  it.each(['Daily', ''])('explains why the selected route cannot send (name=%j)', async (name) => {
    const i18n = createInstance();
    await i18n.init({ lng: locale, resources: { [locale]: { translation: locales[locale] } } });
    const message = '[MODEL_SELECTION_UNAVAILABLE] Route unavailable: ' + JSON.stringify({ name, reasons: name ? ['off'] : [] });
    render(<I18nextProvider i18n={i18n}><ErrorMessageCard message={message} /></I18nextProvider>);
    const summary = name ? i18n.t('modelGroups.picker.switchUnavailable', { name }) + ' ' + i18n.t('modelGroups.why.off')
      : i18n.t('modelGroups.picker.selectedRouteUnavailable');
    expect(screen.getByText(summary)).toBeTruthy();
    expect(screen.queryByText(i18n.t('chat.remoteError.MODEL_SELECTION_UNAVAILABLE'))).toBeNull();
  });

  it.each(['REMOTE_AGENT_TIMEOUT', 'REMOTE_AGENT_LINK_BUSY', 'REMOTE_AGENT_UNRESPONSIVE', 'REMOTE_AGENT_OFFLINE', 'REMOTE_AGENT_ACCESS_DENIED', 'REMOTE_LOCAL_ONLY_PROVIDER', 'DEVICE_LINK_MEDIA_TRANSFER_FAILED', 'DEVICE_LINK_MEDIA_ACCESS_DENIED', 'DEVICE_LINK_BUSY', 'MCP_APPROVAL_CONFIRMATION_TIMEOUT', 'SSH_HARNESS_SWITCH_UNSUPPORTED', 'MODEL_SELECTION_UNAVAILABLE', 'MODEL_CATALOG_UNCONFIRMED', 'HARNESS_SWITCH_NOT_READY'])('preserves curated %s guidance and follows language changes', async code => {
    const i18n = createInstance();
    await i18n.init({ lng: locale, fallbackLng: 'en', resources: Object.fromEntries(Object.entries(locales).map(([lng, common]) => [lng, { translation: common }])) });
    const message = `Error invoking remote method device-link:invoke: Error: [${code}] upstream fallback api_key=private-test-value`;
    render(<I18nextProvider i18n={i18n}><ErrorMessageCard message={message} /></I18nextProvider>);
    const expected = locales[locale].chat.remoteError[code as keyof typeof en.chat.remoteError];
    expect(typeof expected).toBe('string');
    expect(screen.getByText(code === 'DEVICE_LINK_MEDIA_ACCESS_DENIED'
      ? i18n.t('chat.errorBanner.attachmentAccessDeniedRecovery') : expected)).toBeTruthy();
    expect(screen.queryByText(i18n.t('chat.errorBanner.replyFailed'))).toBeNull();
    expect(screen.queryByText(/upstream fallback/)).toBeNull();
    fireEvent.click(screen.getByText(i18n.t('chat.errorBanner.networkShowRaw')));
    expect(screen.getByText(/upstream fallback/).textContent).toContain('[REDACTED]');
    expect(screen.queryByText(/private-test-value/)).toBeNull();
    const next = locale === 'en' ? 'ja' : 'en';
    await act(async () => { await i18n.changeLanguage(next); });
    expect(screen.getByText(i18n.t(code === 'DEVICE_LINK_MEDIA_ACCESS_DENIED'
      ? 'chat.errorBanner.attachmentAccessDeniedRecovery' : `chat.remoteError.${code}`))).toBeTruthy();
    expect(screen.queryByText(locales[locale].chat.remoteError[code as keyof typeof en.chat.remoteError])).toBeNull();
  });

  it.each(['live', 'tail', 'history'] as const)('shows attachment recovery outside details on %s', async surface => {
    const i18n = createInstance();
    await i18n.init({ lng: locale, fallbackLng: 'en', resources: Object.fromEntries(Object.entries(locales).map(([lng, common]) => [lng, { translation: common }])) });
    const error = '[DEVICE_LINK_MEDIA_ACCESS_DENIED] Cannot read the source attachment.';
    render(<I18nextProvider i18n={i18n}>{surface === 'live'
      ? <ErrorBanner error={error} onRetry={vi.fn()} />
      : surface === 'tail'
        ? <ErrorTailErrorBanner errorText={error} onContinue={vi.fn()} onDismiss={vi.fn()} />
        : <ErrorMessageCard message={error} />}</I18nextProvider>);
    expect(screen.getByText(i18n.t('chat.errorBanner.attachmentAccessDeniedTitle'))).toBeTruthy();
    expect(screen.getByText(i18n.t('chat.errorBanner.attachmentAccessDeniedRecovery'))).toBeTruthy();
    expect(screen.getByText(i18n.t('chat.errorBanner.networkShowRaw')).getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText(i18n.t('chat.errorBanner.replyFailed'))).toBeNull();
    expect(screen.queryByText(error)).toBeNull();
  });

  it('names an unavailable attachment without offering a blind retry', async () => {
    const i18n = createInstance();
    await i18n.init({ lng: locale, fallbackLng: 'en', resources: Object.fromEntries(Object.entries(locales).map(([lng, common]) => [lng, { translation: common }])) });
    for (const channel of ['maker:input:enqueue', 'maker:input:steer'] as const) {
      cleanup();
      const failure = new Error(`Error invoking remote method '${channel}': Error: [ATTACHMENT_SOURCE_UNAVAILABLE] sample.png`);
      render(<I18nextProvider i18n={i18n}>
        <ErrorBanner error={remoteErrorMessageForBanner(failure)} retryText="Original draft" onRetry={vi.fn()} />
      </I18nextProvider>);
      expect(screen.getByText(i18n.t('chat.errorBanner.attachmentSourceUnavailableNamed', { name: 'sample.png' }))).toBeTruthy();
      expect(screen.getByText(i18n.t('chat.errorBanner.attachmentSourceUnavailableRecovery'))).toBeTruthy();
      expect(screen.queryByTitle(i18n.t('chat.errorBanner.retryTitle'))).toBeNull();
    }
    cleanup();
    const remoteMissing = new Error("Error invoking remote method 'maker:input:steer': Error: [DEVICE_LINK_MEDIA_TRANSFER_FAILED] Attachment transfer failed (source_unavailable)");
    render(<I18nextProvider i18n={i18n}>
      <ErrorBanner error={remoteErrorMessageForBanner(remoteMissing)} retryText="Original draft" onRetry={vi.fn()} />
    </I18nextProvider>);
    expect(screen.getByText(i18n.t('chat.errorBanner.attachmentSourceUnavailable'))).toBeTruthy();
    expect(screen.getByText(i18n.t('chat.errorBanner.attachmentSourceUnavailableRecovery'))).toBeTruthy();
    expect(screen.queryByTitle(i18n.t('chat.errorBanner.retryTitle'))).toBeNull();
    cleanup();
    const transferFailed = new Error("Error invoking remote method 'maker:input:steer': Error: [DEVICE_LINK_MEDIA_TRANSFER_FAILED] Attachment transfer failed (download_timeout)");
    render(<I18nextProvider i18n={i18n}>
      <ErrorBanner error={remoteErrorMessageForBanner(transferFailed)} retryText="Original draft" onRetry={vi.fn()} />
    </I18nextProvider>);
    expect(screen.getByText(locales[locale].chat.remoteError.DEVICE_LINK_MEDIA_TRANSFER_FAILED)).toBeTruthy();
  });

  it.each([
    ['live', 'REMOTE_LOCAL_ONLY_PROVIDER'], ['tail', 'REMOTE_LOCAL_ONLY_PROVIDER'],
    ['live', 'REMOTE_AGENT_TIMEOUT'], ['tail', 'REMOTE_AGENT_TIMEOUT'],
  ] as const)('keeps %s %s guidance across language changes', async (surface, code) => {
    const i18n = createInstance();
    await i18n.init({ lng: locale, fallbackLng: 'en', resources: Object.fromEntries(Object.entries(locales).map(([lng, common]) => [lng, { translation: common }])) });
    const rawRemoteError = `[${code}] ${code === 'REMOTE_AGENT_TIMEOUT' ? '[INVOKE_TIMEOUT] no invoke-result within 30000ms after first socket write' : 'upstream HTTP 502'}; api_key=private-test-value`;
    const retry = vi.fn();
    const choose = vi.fn();
    const agentDeviceId = code === 'REMOTE_AGENT_TIMEOUT' ? 'share:timeout-target' : undefined;
    const bannerError = remoteErrorMessageForBanner(rawRemoteError);
    expect(bannerError).toContain(`[${code}]`);
    render(<I18nextProvider i18n={i18n}>{surface === 'live'
      ? <ErrorBanner error={bannerError} agentDeviceId={agentDeviceId} retryText="original message" onRetry={retry} onChooseComputer={choose} />
      : <ErrorTailErrorBanner errorText={bannerError} agentDeviceId={agentDeviceId} onContinue={retry} onDismiss={vi.fn()} onChooseComputer={choose} />}</I18nextProvider>);
    expect(screen.getByText(locales[locale].chat.remoteError[code])).toBeTruthy();
    expect(screen.queryByText(locales[locale].chat.errorBanner.replyFailed)).toBeNull();
    expect(screen.queryByText(rawRemoteError)).toBeNull();
    fireEvent.click(screen.getByText(locales[locale].chat.errorBanner.networkShowRaw));
    expect(screen.getByText(code === 'REMOTE_AGENT_TIMEOUT' ? /no invoke-result within 30000ms/ : /upstream HTTP 502/).textContent).toContain('[REDACTED]');
    expect(screen.queryByText(/private-test-value/)).toBeNull();
    expect(retry).not.toHaveBeenCalled();
    if (code === 'REMOTE_AGENT_TIMEOUT') {
      expect(screen.queryByText(locales[locale].sharedTaskRecovery.reason.timeout)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: locales[locale].sharedTaskRecovery.choose }));
      expect(choose).toHaveBeenCalledOnce();
      expect(retry).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTitle(locales[locale].chat.errorBanner.retryTitle));
      expect(retry).toHaveBeenCalledOnce();
    }
    const next = locale === 'en' ? 'ja' : 'en';
    await act(async () => { await i18n.changeLanguage(next); });
    expect(screen.getByText(locales[next].chat.remoteError[code])).toBeTruthy();
    expect(screen.queryByText(locales[locale].chat.remoteError[code])).toBeNull();
  });

  it('does not mistake an unknown remote-code fallback for localized guidance', async () => {
    const i18n = createInstance();
    await i18n.init({ lng: locale, fallbackLng: 'en', resources: { [locale]: { translation: locales[locale] } } });
    render(<I18nextProvider i18n={i18n}><ErrorMessageCard message="[REMOTE_UNKNOWN] Arbitrary English diagnostics" /></I18nextProvider>);
    expect(screen.getByText(locales[locale].chat.errorBanner.replyFailed)).toBeTruthy();
    expect(screen.queryByText(/Arbitrary English/)).toBeNull();
  });

  it.each(['live', 'tail', 'history'] as const)('localizes %s and keeps diagnostics collapsed, with existing recovery', async surface => {
    const i18n = createInstance();
    await i18n.init({ lng: locale, fallbackLng: 'en', resources: Object.fromEntries(Object.entries(locales).map(([lng, common]) => [lng, { translation: common }])) });
    const retry = vi.fn();
    render(<I18nextProvider i18n={i18n}>{surface === 'live'
      ? <ErrorBanner error={raw} retryText="original-welcome" onRetry={retry} />
      : surface === 'tail'
        ? <ErrorTailErrorBanner errorText={raw} onContinue={retry} onDismiss={vi.fn()} />
        : <ErrorMessageCard message={raw} />}</I18nextProvider>);
    const copy = locales[locale].chat.errorBanner;
    expect(screen.getByText(copy.requestFormatError)).toBeTruthy();
    expect(screen.queryByText(raw)).toBeNull();
    expect(retry).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText(copy.networkShowRaw));
    expect(screen.getByText(raw)).toBeTruthy();
    fireEvent.click(screen.getByText(copy.networkHideRaw));
    expect(screen.queryByText(raw)).toBeNull();
    if (surface !== 'history') {
      fireEvent.click(screen.getByTitle(copy.retryTitle));
      expect(retry).toHaveBeenCalledTimes(1);
      if (surface === 'live') expect(retry).toHaveBeenCalledWith('original-welcome');
    }
    const next = locale === 'en' ? 'ja' : 'en';
    await act(async () => { await i18n.changeLanguage(next); });
    expect(screen.getByText(locales[next].chat.errorBanner.requestFormatError)).toBeTruthy();
    expect(screen.getByText(locales[next].chat.errorBanner.networkShowRaw)).toBeTruthy();
  });

  it.each(['live', 'history'] as const)('hides unknown English errors and redacts details in %s', async surface => {
    const i18n = createInstance();
    await i18n.init({ lng: locale, fallbackLng: 'en', resources: { [locale]: { translation: locales[locale] } } });
    const error = 'Unexpected provider failure; api_key=private-test-value';
    render(<I18nextProvider i18n={i18n}>{surface === 'live'
      ? <ErrorBanner error={error} onRetry={vi.fn()} />
      : <ErrorMessageCard message={error} />}</I18nextProvider>);
    expect(screen.getByText(locales[locale].chat.errorBanner.replyFailed)).toBeTruthy();
    expect(screen.queryByText(/Unexpected provider/)).toBeNull();
    fireEvent.click(screen.getByText(locales[locale].chat.errorBanner.networkShowRaw));
    expect(screen.getByText(/Unexpected provider failure/).textContent).toContain('[REDACTED]');
    expect(screen.queryByText(/private-test-value/)).toBeNull();
  });

  it.each(['live', 'tail', 'history'] as const)('asks a WeChat task to confirm directly in %s', async surface => {
    const i18n = createInstance();
    await i18n.init({ lng: locale, fallbackLng: 'en', resources: Object.fromEntries(Object.entries(locales).map(([lng, common]) => [lng, { translation: common }])) });
    const rawRemoteError = '[AUTO_REVIEW_UNAVAILABLE] upstream fallback api_key=private-test-value';
    const bannerError = remoteErrorMessageForBanner(rawRemoteError);
    const generic = locales[locale].chat.remoteError.AUTO_REVIEW_UNAVAILABLE;
    const wechat = locales[locale].chat.remoteError.AUTO_REVIEW_UNAVAILABLE_WECHAT;
    const renderSurface = (sessionSource?: string) => {
      cleanup();
      render(<MemoryRouter><I18nextProvider i18n={i18n}>{surface === 'live'
        ? <ErrorBanner error={bannerError} sessionSource={sessionSource} onRetry={vi.fn()} />
        : surface === 'tail'
          ? <ErrorTailErrorBanner errorText={bannerError} sessionSource={sessionSource} onContinue={vi.fn()} onDismiss={vi.fn()} />
          : <ErrorMessageCard message={rawRemoteError} sessionSource={sessionSource} canConfigureAutoReview />}</I18nextProvider></MemoryRouter>);
    };
    renderSurface('desktop');
    expect(screen.getByText(generic)).toBeTruthy();
    expect(screen.getByRole('button', { name: locales[locale].settings.tabs.providers })).toBeTruthy();
    expect(screen.getByRole('button', { name: locales[locale].settings.sections.auxiliaryModels })).toBeTruthy();
    expect(screen.queryByText(wechat)).toBeNull();
    renderSurface('wechat');
    expect(screen.getByText(wechat)).toBeTruthy();
    expect(screen.getByRole('button', { name: locales[locale].settings.tabs.providers })).toBeTruthy();
    expect(screen.getByRole('button', { name: locales[locale].settings.sections.auxiliaryModels })).toBeTruthy();
    expect(screen.queryByText(generic)).toBeNull();
    expect(screen.queryByText(/Switch this task/)).toBeNull();
  });
});

it.each(['live', 'tail', 'history'] as const)('localizes quota exhaustion on %s without permission escalation', async surface => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const message = '[AUTO_REVIEW_UNAVAILABLE_QUOTA] PRIVATE_UPSTREAM_BODY';
  render(<MemoryRouter><I18nextProvider i18n={i18n}>{surface === 'live'
    ? <ErrorBanner error={message} onRetry={vi.fn()} />
    : surface === 'tail'
      ? <ErrorTailErrorBanner errorText={message} onContinue={vi.fn()} onDismiss={vi.fn()} />
      : <ErrorMessageCard message={message} canConfigureAutoReview />}</I18nextProvider></MemoryRouter>);
  expect(screen.getByText(zhCN.chat.remoteError.AUTO_REVIEW_UNAVAILABLE_QUOTA)).toBeTruthy();
  expect(screen.getByRole('button', { name: zhCN.settings.tabs.providers })).toBeTruthy();
  expect(screen.getByRole('button', { name: zhCN.settings.sections.auxiliaryModels })).toBeTruthy();
  expect(screen.queryByText(/PRIVATE_UPSTREAM_BODY|完全访问/)).toBeNull();
});

it.each(['AUTO_REVIEW_UNAVAILABLE', 'AUTO_REVIEW_UNAVAILABLE_QUOTA'] as const)(
  'keeps local settings out of remote and shared %s notices', async code => {
    const i18n = createInstance();
    await i18n.init({ lng: 'en', resources: { en: { translation: en } } });
    const message = `[${code}] PRIVATE_UPSTREAM_BODY`;
    render(<MemoryRouter><I18nextProvider i18n={i18n}>
      <ErrorBanner error={message} remoteHostId="host" onRetry={vi.fn()} />
      <ErrorBanner error={message} agentDeviceId="agent" onRetry={vi.fn()} />
      <ErrorTailErrorBanner errorText={message} deviceLinkDeviceId={sharedTaskHostPeer('shared-task', 'desktop')}
        onContinue={vi.fn()} onDismiss={vi.fn()} />
      <ErrorMessageCard message={message} />
    </I18nextProvider></MemoryRouter>);
    expect(screen.getAllByText(en.chat.remoteError[code])).toHaveLength(4);
    expect(screen.queryByText(en.settings.tabs.providers)).toBeNull();
    expect(screen.queryByText(en.settings.sections.auxiliaryModels)).toBeNull();
    expect(screen.queryByText(/PRIVATE_UPSTREAM_BODY/)).toBeNull();
  },
);

it('distinguishes a refused response from the unavailable fallback in live and saved errors', async () => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const message = CLAUDE_REFUSAL_FALLBACK_UNAVAILABLE_MESSAGE;
  render(
    <I18nextProvider i18n={i18n}>
      <ErrorBanner error={message} errorReason="provider-safety-refusal" onRetry={vi.fn()} />
      <ErrorTailErrorBanner errorText={message} onContinue={vi.fn()} onDismiss={vi.fn()} />
      <ErrorMessageCard message={message} reason="provider-safety-refusal" />
    </I18nextProvider>,
  );
  expect(screen.getAllByText(zhCN.chat.errorBanner.claudeRefusalFallbackUnavailable)).toHaveLength(3);
  expect(screen.queryByTitle(zhCN.chat.errorBanner.retryTitle)).toBeNull();
});

it.each(['live', 'tail', 'history'] as const)(
  'explains provider safety refusal on %s without offering Retry or auth/computer bypass',
  async (surface) => {
    const i18n = createInstance();
    await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
    const rawSafetyError = JSON.stringify({
      type: 'error',
      sequence_number: 401,
      error: {
        type: 'invalid_request_error',
        code: 'safety_violation',
        message: 'Output blocked by upstream safety policy; api_key=sk-secret-value-12345',
      },
    });
    const retry = vi.fn();
    const chooseComputer = vi.fn();
    render(
      <I18nextProvider i18n={i18n}>
        {surface === 'live' ? (
          <ErrorBanner
            error={rawSafetyError}
            errorReason="provider-safety-refusal"
            agentKind="codex"
            agentDeviceId="share:peer"
            retryText="blocked-prompt"
            onRetry={retry}
            onChooseComputer={chooseComputer}
            modelGroupSwitch={{ label: '换到其他模型继续', onSwitch: async () => true }}
          />
        ) : surface === 'tail' ? (
          <ErrorTailErrorBanner
            errorText={rawSafetyError}
            errorReason="provider-safety-refusal"
            agentKind="codex"
            agentDeviceId="share:peer"
            onContinue={retry}
            onDismiss={vi.fn()}
            onChooseComputer={chooseComputer}
          />
        ) : (
          <ErrorMessageCard message={rawSafetyError} reason="provider-safety-refusal" />
        )}
      </I18nextProvider>,
    );
    expect(screen.getByText(zhCN.chat.errorBanner.providerSafetyRefusal)).toBeTruthy();
    expect(screen.getByText(/Output blocked by upstream safety policy/)).toBeTruthy();
    expect(screen.queryByText(/sk-secret-value-12345/)).toBeNull();
    expect(screen.queryByTitle(zhCN.chat.errorBanner.retryTitle)).toBeNull();
    if (surface === 'live') {
      expect(screen.getByText('换到其他模型继续')).toBeTruthy();
    } else {
      expect(screen.queryByText('换到其他模型继续')).toBeNull();
    }
    expect(screen.queryByText(zhCN.sharedTaskRecovery.choose)).toBeNull();
    fireEvent.click(screen.getByText(zhCN.chat.errorBanner.networkShowRaw));
    expect(screen.getByText(/safety_violation/)).toBeTruthy();
  },
);

it.each(['live', 'tail', 'history'] as const)(
  'explains the Claude cybersecurity refusal log example on %s (including legacy rows without safety reason) and keeps #12371 plugin wording collapsed',
  async (surface) => {
    const i18n = createInstance();
    await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
    const cyberRefusal = 'This request was flagged for possible cybersecurity risk.';
    const retry = vi.fn();
    const switchModelAndRetry = vi.fn();
    render(
      <I18nextProvider i18n={i18n}>
        {surface === 'live' ? (
          <ErrorBanner
            error={cyberRefusal}
            errorReason="provider-safety-refusal"
            agentKind="cc"
            retryText="blocked-prompt"
            onRetry={retry}
            onSwitchModelAndRetry={switchModelAndRetry}
            modelGroupSwitch={{ label: '换到其他模型继续', onSwitch: async () => true }}
          />
        ) : surface === 'tail' ? (
          <ErrorTailErrorBanner
            errorText={cyberRefusal}
            errorReason="turn-failed"
            agentKind="cc"
            onContinue={retry}
            onDismiss={vi.fn()}
            onSwitchModelAndRetry={switchModelAndRetry}
          />
        ) : (
          <ErrorMessageCard message={cyberRefusal} reason="turn-failed" />
        )}
      </I18nextProvider>,
    );
    expect(screen.getByText(zhCN.chat.errorBanner.providerSafetyRefusal)).toBeTruthy();
    expect(screen.queryByTitle(zhCN.chat.errorBanner.retryTitle)).toBeNull();
    if (surface === 'live') {
      expect(screen.getByText('换到其他模型继续')).toBeTruthy();
    } else {
      expect(screen.queryByText('换到其他模型继续')).toBeNull();
    }
    if (surface !== 'history') {
      const switchButton = screen.getByText(zhCN.chat.errorBanner.switchModelAndRetry);
      fireEvent.click(switchButton);
      expect(switchModelAndRetry).toHaveBeenCalledOnce();
    }
    expect(screen.queryByText(cyberRefusal)).toBeNull();
    fireEvent.click(screen.getByText(zhCN.chat.errorBanner.networkShowRaw));
    expect(screen.getByText(cyberRefusal)).toBeTruthy();

    if (surface === 'live') {
      cleanup();
      render(
        <I18nextProvider i18n={i18n}>
          <ErrorBanner
            error={cyberRefusal}
            errorReason="provider-safety-refusal"
            agentKind="cc"
            retryText="blocked-prompt"
            onRetry={retry}
            onSwitchModelAndRetry={switchModelAndRetry}
            modelSwitchedSinceRefusal
          />
        </I18nextProvider>,
      );
      expect(screen.queryByText(zhCN.chat.errorBanner.switchModelAndRetry)).toBeNull();
      const unlockedRetry = screen.getByTitle(zhCN.chat.errorBanner.retryTitle);
      expect(unlockedRetry).toBeTruthy();
      fireEvent.click(unlockedRetry);
      expect(retry).toHaveBeenCalledWith('blocked-prompt');
    }

    cleanup();
    const codexOutputBlock = JSON.stringify({
      error: {
        type: 'invalid_request_error',
        code: 'safety_violation',
        message: 'Synthetic plugin blocked the output stream. api_key=sk-secret-value-99999',
      },
      sequence_number: 502,
    });
    render(
      <I18nextProvider i18n={i18n}>
        <ErrorBanner error={codexOutputBlock} errorReason="turn-failed" agentKind="codex" onRetry={retry} />
      </I18nextProvider>,
    );
    expect(screen.getByText(zhCN.chat.errorBanner.providerSafetyRefusal)).toBeTruthy();
    expect(screen.queryByText(/plugin blocked the output stream/)).toBeNull();
    fireEvent.click(screen.getByText(zhCN.chat.errorBanner.networkShowRaw));
    expect(screen.getByText(/plugin blocked the output stream/)).toBeTruthy();
    expect(screen.queryByText(/sk-secret-value-99999/)).toBeNull();

    cleanup();
    const localPluginError = `Local plugin hook failed: "${cyberRefusal}"`;
    render(
      <I18nextProvider i18n={i18n}>
        <ErrorBanner error={localPluginError} retryText="retry-ok" onRetry={retry} />
      </I18nextProvider>,
    );
    expect(screen.getByText(zhCN.chat.errorBanner.replyFailed)).toBeTruthy();
    expect(screen.getByTitle(zhCN.chat.errorBanner.retryTitle)).toBeTruthy();
  },
);

it.each([
  ['session_event_loop_crashed', 'Session event loop stopped unexpectedly without a terminal event', zhCN.logic.errors.sessionInterrupted],
  ['session_closed_mid_turn', 'Session closed before the current turn delivered a terminal event', zhCN.logic.errors.sessionClosedMidTurn],
  ['orca_worker_archived_mid_turn', 'Session closed before the current turn delivered a terminal event (Orca Lead requested Worker archive)', zhCN.logic.errors.orcaWorkerArchivedMidTurn],
])('names the unfinished turn instead of blaming the model (%s)', async (reason, rawMessage, expected) => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const { rerender } = render(<I18nextProvider i18n={i18n}>
    <ErrorBanner error={rawMessage} errorReason={reason} onRetry={vi.fn()} />
  </I18nextProvider>);
  expect(screen.getByText(expected)).toBeTruthy();
  expect(screen.queryByText(rawMessage)).toBeNull();
  rerender(<I18nextProvider i18n={i18n}>
    <ErrorMessageCard message={rawMessage} reason={reason} />
  </I18nextProvider>);
  expect(screen.getByText(expected)).toBeTruthy();
  expect(screen.queryByText(rawMessage)).toBeNull();
});

it.each(['live', 'history'] as const)('shows certificate guidance in %s', async surface => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const message = 'Connection error.: unable to get local issuer certificate (UNABLE_TO_GET_ISSUER_CERT_LOCALLY)';
  render(<I18nextProvider i18n={i18n}>{surface === 'history'
    ? <ErrorMessageCard message={message} reason="pi-gateway-drop" />
    : <ErrorBanner error={message} agentKind="pi" onRetry={vi.fn()} />}</I18nextProvider>);
  expect(screen.getByText(zhCN.providerError.CERT_ERROR)).toBeTruthy();
});

it.each([
  ['Git 无法读取检出所需的对象，请先补全本地仓库再重试。如果使用了部分克隆，请确认目标分支的文件内容已下载到本地',
    'Git 无法读取检出所需的对象，请先补全本地仓库再重试'],
  ['操作失败。请检查本地 Git 仓库后重试', zhCN.ipcError.PRECONDITION_FAILED],
])('shows the appropriate initial banner for checkout refusal %s', async (detail, expected) => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
  const error = `[PRECONDITION_FAILED] 工作区检出未完成，已停止本轮任务。${detail}`;
  render(<I18nextProvider i18n={i18n}><ErrorBanner agentKind="pi" error={error} onRetry={vi.fn()} /></I18nextProvider>);
  expect(screen.getByText(expected)).toBeTruthy();
  expect(screen.queryByText(detail, { exact: false })).toBeNull();
});

it.each([
  '[REMOTE_AGENT_UNAVAILABLE] CINDY_UPSTREAM_DISCONNECTED\nrequestedTarget=abc; channel=maker:remote-agent:v1',
  '[REMOTE_AGENT_UNAVAILABLE] [SHARED_TASK_RECOVERY_unknown] [SHARED_TASK_STAGE_executor] [SHARED_TASK_CODE_APP_NOT_RUNNING] Shared task recovery failed',
])('keeps the closed app explanation and the computer picker in a shared task (%s)', async (raw) => {
  const i18n = createInstance();
  await i18n.init({ lng: 'en', resources: { en: { translation: en } }, interpolation: { defaultVariables: { appName: 'Cindy' } } });
  const copy = 'Cindy isn’t running on the computer that runs the Agent. Open it there.';
  const history = render(<I18nextProvider i18n={i18n}><ErrorMessageCard message={raw} /></I18nextProvider>);
  expect(screen.getByText(copy)).toBeTruthy();
  history.unmount();
  render(<I18nextProvider i18n={i18n}><ErrorBanner error={raw} agentDeviceId="share:one"
    onRetry={vi.fn()} onChooseComputer={vi.fn()} /></I18nextProvider>);
  expect(screen.getByText(copy)).toBeTruthy();
  expect(screen.queryByText(en.sharedTaskRecovery.reason.unknown)).toBeNull();
  expect(screen.getByRole('button', { name: en.sharedTaskRecovery.choose })).toBeTruthy();
});
