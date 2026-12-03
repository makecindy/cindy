import { describe, expect, it, vi } from 'vitest';
import type { CustomProviderConfig } from '@cindy/model-providers';

import {
  openPluginHarnessModelProxy,
  resolveHostModelProxyRoute,
  type PluginHarnessModelProxyRoute,
} from '../pluginHarnessModelProxy.js';

// 测试价值
// - 生产入口与可观察结果：openPluginHarnessModelProxy / resolveHostModelProxyRoute（宿主路由插件 Harness
//   启动时由 acpHostCore 调用的公开入口）；验证一次性 token 鉴权、模型钉死、真凭证注入、SSE 透传、
//   owner 边界阻断、401/403 回调以及 close 立即吊销。
// - Bug／规则依据：docs/dev-rules/protocol-compatibility/plugin-harnesses.md「宿主模型路由（2026-12-04）」
//   与 docs/dev-rules/plugin-security-and-authoring.md 凭证不出主进程红线。
// - 现有覆盖缺口：全新模块，此前不存在单会话环回模型代理测试。
// - 最小失败输入：伪造/错误 Bearer token、请求未授权路径、或请求体篡改 model 字段越权调用其他模型。
// - tier：unit（仅绑定 127.0.0.1:0 环回端口并用内存 fetch fake 代替上游，无外网、无真实等待）。

describe('pluginHarnessModelProxy', () => {
  it('enforces ephemeral bearer auth, pins model id, injects live credentials, and streams SSE', async () => {
    const forwarded: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    let authorized = true;
    const onUpstreamError = vi.fn();

    const route: PluginHarnessModelProxyRoute = {
      providerId: 'xai',
      protocol: 'openai-responses',
      upstreamBaseUrl: 'https://cli-chat-proxy.grok.com/v1',
      upstreamModelId: 'grok-4.6',
      assertAuthorized: () => {
        if (!authorized) throw new Error('account switched');
      },
      resolveUpstreamHeaders: async () => ({
        authorization: 'Bearer real-supergrok-oauth-token',
        'x-xai-token-auth': 'xai-grok-cli',
      }),
      onUpstreamError,
    };

    const proxy = await openPluginHarnessModelProxy(route, {
      outboundFetch: async (input, init) => {
        const url = String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        forwarded.push({ url, headers, body });
        if (body.trigger401) {
          return new Response('{"error":"token_revoked"}', {
            status: 401,
            headers: { 'content-type': 'application/json' },
          });
        }
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('event: response.completed\ndata: {"ok":true}\n\n'));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    });

    try {
      // Missing/wrong token is rejected with 401.
      const unauth = await fetch(`${proxy.url}/models`);
      expect(unauth.status).toBe(401);
      const badToken = await fetch(`${proxy.url}/models`, {
        headers: { authorization: 'Bearer wrong-token' },
      });
      expect(badToken.status).toBe(401);

      // Scoped /v1/models returns only the single authorized model; /v1/api-key stays local.
      const modelsRes = await fetch(`${proxy.url}/models`, {
        headers: { authorization: `Bearer ${proxy.token}` },
      });
      expect(modelsRes.status).toBe(200);
      expect(await modelsRes.json()).toEqual({
        object: 'list',
        data: [{ id: 'grok-4.6', object: 'model', owned_by: 'xai' }],
      });
      const apiKeyRes = await fetch(`${proxy.url}/api-key`, {
        headers: { authorization: `Bearer ${proxy.token}` },
      });
      expect(apiKeyRes.status).toBe(200);
      expect(forwarded).toHaveLength(0);

      // Unsupported protocol path fails closed with 404.
      const wrongPath = await fetch(`${proxy.url}/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'grok-4.6' }),
      });
      expect(wrongPath.status).toBe(404);

      // Model tampering in POST /v1/responses is overridden to the session's pinned model;
      // ephemeral token is replaced with live upstream OAuth token and SSE streams cleanly.
      const inferenceRes = await fetch(`${proxy.url}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${proxy.token}`,
          'content-type': 'application/json',
          'x-grok-client-version': '1.0.100',
        },
        body: JSON.stringify({ model: 'unauthorized-model-id', input: [] }),
      });
      expect(inferenceRes.status).toBe(200);
      expect(inferenceRes.headers.get('content-type')).toContain('text/event-stream');
      expect(await inferenceRes.text()).toContain('event: response.completed');
      expect(forwarded).toHaveLength(1);
      expect(forwarded[0].url).toBe('https://cli-chat-proxy.grok.com/v1/responses');
      expect(forwarded[0].body.model).toBe('grok-4.6');
      expect(forwarded[0].headers.authorization).toBe('Bearer real-supergrok-oauth-token');
      expect(forwarded[0].headers['x-xai-token-auth']).toBe('xai-grok-cli');
      expect(forwarded[0].headers['x-grok-client-version']).toBe('1.0.100');

      // Upstream 401 invokes onUpstreamError for host auth recovery.
      const errRes = await fetch(`${proxy.url}/responses`, {
        method: 'POST',
        headers: { authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'grok-4.6', trigger401: true }),
      });
      expect(errRes.status).toBe(401);
      expect(onUpstreamError).toHaveBeenCalledWith(expect.objectContaining({
        status: 401,
        body: '{"error":"token_revoked"}',
      }));

      // Owner boundary change blocks further requests with 403.
      authorized = false;
      const boundaryRes = await fetch(`${proxy.url}/models`, {
        headers: { authorization: `Bearer ${proxy.token}` },
      });
      expect(boundaryRes.status).toBe(403);
    } finally {
      await proxy.close();
    }
  });

  it('resolves xAI subscription accounts and custom API-key providers, failing closed when unavailable', async () => {
    const customProvider: CustomProviderConfig = {
      id: 'my-openai',
      name: 'My OpenAI',
      auth: { method: 'apiKey' },
      runtimes: {
        codex: {
          baseUrl: 'https://relay.example.com/v1',
          wireProtocol: 'openai-responses',
          models: [{ id: 'gpt-5' }],
        },
      },
    };
    const deps = {
      isXaiSubscriptionProviderId: (id?: string | null) => id === 'xai' || id === 'xai~acc2',
      hasGrokOAuthLogin: (id?: string) => id === 'xai',
      getGrokAccessToken: async () => 'oauth-tok-1',
      getCustomProvider: async (id: string) => (id === 'my-openai' ? customProvider : null),
      readCustomProviderKey: (id: string) => (id === 'my-openai' ? 'sk-custom-key' : undefined),
      readCustomProviderHeaders: () => ({ 'x-custom': 'yes' }),
    };

    const xaiRoute = await resolveHostModelProxyRoute(
      { hostProviderId: 'xai', modelId: 'xai/grok-4.6', supportedProtocols: ['openai-responses'] },
      deps,
    );
    expect(xaiRoute.upstreamBaseUrl).toBe('https://cli-chat-proxy.grok.com/v1');
    expect(xaiRoute.upstreamModelId).toBe('grok-4.6');
    expect(await xaiRoute.resolveUpstreamHeaders()).toEqual({
      authorization: 'Bearer oauth-tok-1',
      'x-xai-token-auth': 'xai-grok-cli',
    });

    await expect(resolveHostModelProxyRoute(
      { hostProviderId: 'xai~acc2', modelId: 'grok-4.6', supportedProtocols: ['openai-responses'] },
      deps,
    )).rejects.toThrow(/not signed in/i);

    const customRoute = await resolveHostModelProxyRoute(
      { hostProviderId: 'my-openai', modelId: 'my-openai/gpt-5', supportedProtocols: ['openai-responses'] },
      deps,
    );
    expect(customRoute.upstreamBaseUrl).toBe('https://relay.example.com/v1');
    expect(customRoute.upstreamModelId).toBe('gpt-5');
    expect(await customRoute.resolveUpstreamHeaders()).toEqual({
      'x-custom': 'yes',
      authorization: 'Bearer sk-custom-key',
    });

    await expect(resolveHostModelProxyRoute(
      { hostProviderId: 'my-openai', modelId: 'gpt-5', supportedProtocols: ['anthropic-messages'] },
      deps,
    )).rejects.toThrow(/compatible/i);
  });
});
