import { describe, expect, it, vi } from 'vitest';
import { buildUserProvider } from '@cindy/model-providers';
import { setCustomProviders } from '../active-catalog.js';
import { setCustomProviderKeyReader } from '../provider-route.js';
import { setSessionProvider, clearSessionProvider } from '../session-provider-store.js';

const mockState = vi.hoisted(() => ({
  createResponsesAnthropicHandler: vi.fn(() => ({ handle: vi.fn(async () => undefined) })),
  createResponsesChatHandler: vi.fn(() => ({ handle: vi.fn(async () => undefined) })),
  handlePiProviderRequest: vi.fn(async (_fetchImpl: unknown, _body: unknown) => undefined),
}));

vi.mock('../pi-provider-transport.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../pi-provider-transport.js')>()),
  handlePiProviderRequest: mockState.handlePiProviderRequest,
}));

vi.mock('@cindy/responses-anthropic-bridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cindy/responses-anthropic-bridge')>()),
  createResponsesAnthropicHandler: mockState.createResponsesAnthropicHandler,
}));

vi.mock('@cindy/responses-chat-bridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cindy/responses-chat-bridge')>()),
  createResponsesChatHandler: mockState.createResponsesChatHandler,
}));

import { createCodexProxyHost, type CodexProxyHostPorts } from '../codex-proxy-host.js';

const ports = (): CodexProxyHostPorts => ({
  isRequestDeltaEnabled: () => false,
  bearerKeyFromHeaders: () => null,
  reportCindyGatewayKeyRejected: () => {},
  createAttachmentRecovery: () => null,
  createRequestSizeController: (_resolve: unknown, preprocessor: import('@cindy/anthropic-compat-proxy').InlineImagePreprocessor): ReturnType<CodexProxyHostPorts['createRequestSizeController']> => ({ preprocessor, control: async () => null }),
  restrictSubscriptionRequest: (decision: unknown) => decision,
  withSubscriptionFastRequestPolicy: (decision: unknown) => decision,
  peekGrokAccessToken: () => null,
  isClaudeSubscriptionProviderId: () => false,
  isXaiSubscriptionProviderId: (id?: string | null) => id === 'xai',
  buildCodexGatewayBaseUrl: () => 'http://127.0.0.1:2/v1',
  CODEX_OAUTH_UPSTREAM: 'http://127.0.0.1:3',
  claudeUpstreamEndpoint: () => 'http://127.0.0.1:2',
  isOpenAiSubscriptionProviderId: (id?: string | null) => id === 'openai',
  createXaiProxyAuthInvalidationObserver: () => undefined,
  resolveDesktopOutboundProxy: async () => null,
  outboundFetch: async () => new Response(null),
  readSilentEncryptedRetrySettings: () => ({ enabled: false }),
  recordXaiRateLimitSnapshot: () => {},
  CODEX_IMAGE_GENERATION_ACTOR_HEADER: 'x-cindy-image-generation-actor',
  codexCustomProviderRoutesSignature: () => '',
  findCodexAppliedCustomProviderRoute: () => null,
  isCodexCustomProviderNamespacePath: () => false,
  parseCodexCustomProviderPath: () => ({ kind: 'not-custom-provider-route' }),
  relativeProviderRequestPath: (url: string) => url,
  setAppliedCustomProviderRoutes: () => {},
} as unknown as CodexProxyHostPorts);

describe('codex proxy local bridge instructions deduplication', () => {
  it.each([
    ['openai-chat', 'Part APart B', 'refusal', true],
    ['anthropic-messages', 'Part A\n\nPart B', 'refusal', true],
    ['anthropic-messages', 'Part A\n\n\n\nPart B', '', true],
    ['anthropic-messages', 'Part A\n\n   \n\nPart B', '   ', true],
    ['anthropic-messages', 'Part A\n\nPart B', '   ', false],
    ['anthropic-messages', 'Part A\n\nMID\n\nPart B', 'refusal', false],
  ] as const)('matches %s serialized developer content %#', async (wireProtocol, prompt, middle, append) => {
    const host = createCodexProxyHost(ports());
    const providerId = 'custom-bridge-serialization';
    const sessionId = 'session-serialization';
    const threadId = 'thread-serialization';
    const handler = wireProtocol === 'openai-chat'
      ? mockState.createResponsesChatHandler : mockState.createResponsesAnthropicHandler;
    const handle = vi.fn(async () => undefined);
    handler.mockReturnValueOnce({ handle });
    setCustomProviders([buildUserProvider({
      id: providerId,
      name: 'Custom bridge',
      runtimes: { codex: {
        baseUrl: 'https://api.example.com/v1',
        wireProtocol,
        models: [{ id: 'catalog-model', name: 'catalog-model' }],
      } },
    })]);
    setCustomProviderKeyReader(() => 'bridge-key');
    host.registerComposed(sessionId, threadId, prompt);
    setSessionProvider(sessionId, providerId);
    host.setCodexProxyAuthInjection('env-key');
    try {
      const body = {
        model: 'uncatalogued-model',
        instructions: 'BASE',
        input: [{
          type: 'message',
          role: 'developer',
          content: [
            { type: 'input_text', text: 'Part A' },
            middle === 'refusal' ? { type: 'refusal', refusal: 'MID' } : { type: 'text', text: middle },
            { type: 'input_text', text: 'Part B' },
          ],
        }],
      };
      const ctx = { reqId: 1, method: 'POST', url: '/responses', headers: { 'thread-id': threadId } };
      const decision = await host.createModelRoutingTransform()(body, ctx);
      await decision!.localHandler!({
        rawBody: Buffer.from(JSON.stringify(body)), parsedBody: body, ctx, res: {} as never,
      });
      expect(handle).toHaveBeenCalledWith(expect.objectContaining({
        parsedBody: expect.objectContaining({ instructions: append ? `BASE\n\n${prompt}` : 'BASE' }),
      }));
    } finally {
      handler.mockReset();
      host.unregister(sessionId);
      clearSessionProvider(sessionId);
      setCustomProviderKeyReader(() => null);
      setCustomProviders([]);
    }
  });

  it.each(['openai-chat', 'anthropic-messages'] as const)(
    'does not duplicate product instructions on the %s local bridge when body.input already contains a developer message',
    async (wireProtocol) => {
      const host = createCodexProxyHost(ports());
      const providerId = `custom-dedupe-${wireProtocol}`;
      const sessionId = `session-dedupe-${wireProtocol}`;
      const threadId = `thread-dedupe-${wireProtocol}`;
      const modelId = wireProtocol === 'openai-chat' ? 'bridge-chat-model' : 'claude-sonnet-4-6';
      const baseUrl = wireProtocol === 'openai-chat' ? 'https://api.example.com/v1' : 'https://api.anthropic.com';
      const productPrompt = 'HOST PRODUCT PROMPT\n' + 'x'.repeat(256);

      const capturedBodies: Array<Record<string, unknown>> = [];
      if (wireProtocol === 'openai-chat') {
        mockState.createResponsesChatHandler.mockReturnValueOnce({
          handle: vi.fn(async ({ parsedBody }: { parsedBody: Record<string, unknown> }) => {
            capturedBodies.push(parsedBody);
          }),
        } as never);
      } else {
        mockState.handlePiProviderRequest.mockImplementation(async (_fetchImpl, body) => {
          capturedBodies.push(body as unknown as Record<string, unknown>);
        });
      }

      setCustomProviders([
        buildUserProvider({
          id: providerId,
          name: `Custom ${wireProtocol}`,
          runtimes: {
            codex: {
              baseUrl,
              wireProtocol,
              models: [{ id: modelId, name: modelId }],
            },
          },
        }),
      ]);
      setCustomProviderKeyReader(() => 'bridge-key');
      host.registerComposed(sessionId, threadId, productPrompt);
      setSessionProvider(sessionId, providerId);
      host.setCodexProxyAuthInjection('env-key');

      try {
        const alreadyPresentBody = {
          model: modelId,
          instructions: 'BASE_PROMPT',
          input: [
            {
              type: 'message',
              role: 'developer',
              content: [{ type: 'input_text', text: productPrompt }],
            },
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
          ],
        };
        const ctx = {
          reqId: 1,
          method: 'POST',
          url: '/responses',
          headers: { 'thread-id': threadId },
        };
        const decision = await Promise.resolve(host.createModelRoutingTransform()(alreadyPresentBody, ctx));
        expect(decision?.localHandler).toBeTypeOf('function');
        await decision!.localHandler!({
          rawBody: Buffer.from(JSON.stringify(alreadyPresentBody)),
          parsedBody: alreadyPresentBody,
          ctx,
          res: {} as never,
        });
        expect(capturedBodies).toHaveLength(1);
        expect(capturedBodies[0]!.instructions).toBe('BASE_PROMPT');

        const userOnlyBody = {
          model: modelId,
          instructions: 'BASE_PROMPT',
          input: [
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: productPrompt }] },
          ],
        };
        await decision!.localHandler!({
          rawBody: Buffer.from(JSON.stringify(userOnlyBody)),
          parsedBody: userOnlyBody,
          ctx,
          res: {} as never,
        });
        expect(capturedBodies).toHaveLength(2);
        expect(capturedBodies[1]!.instructions).toBe(`BASE_PROMPT\n\n${productPrompt}`);

        for (const includeNewline of [false, true]) {
          const [title, detail] = productPrompt.split('\n');
          const splitBody = {
            ...alreadyPresentBody,
            input: [{
              type: 'message',
              role: 'developer',
              content: [
                { type: 'input_text', text: includeNewline ? `${title}\n` : title },
                { type: 'input_text', text: detail },
              ],
            }],
          };
          await decision!.localHandler!({
            rawBody: Buffer.from(JSON.stringify(splitBody)),
            parsedBody: splitBody,
            ctx,
            res: {} as never,
          });
          expect(capturedBodies.at(-1)!.instructions).toBe(
            includeNewline ? 'BASE_PROMPT' : `BASE_PROMPT\n\n${productPrompt}`,
          );
        }
      } finally {
        mockState.handlePiProviderRequest.mockReset();
        host.unregister(sessionId);
        clearSessionProvider(sessionId);
        setCustomProviderKeyReader(() => null);
        setCustomProviders([]);
      }
    },
  );
});
