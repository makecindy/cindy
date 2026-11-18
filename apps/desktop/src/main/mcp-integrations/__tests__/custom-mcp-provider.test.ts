import { describe, expect, it, vi } from 'vitest';

import type { McpProviderContext } from '@cindy/maker-core';
import type { CustomMcpConfig } from '../../../shared/customMcp.js';
import { CustomMcpProvider } from '../custom-mcp-provider.js';

const ctx: McpProviderContext = { agentKind: 'claude-code', workingDir: '/tmp' };

function make(config: Partial<Extract<CustomMcpConfig, { transport: 'http' | 'sse' }>>, token: string | null = null): CustomMcpProvider {
  const full: CustomMcpConfig = {
    id: 'mytools',
    name: 'My Tools',
    transport: 'http',
    url: 'https://example.com/mcp',
    headers: {},
    ...config,
  };
  return new CustomMcpProvider(full, () => token);
}

describe('CustomMcpProvider', () => {
  it('keeps the previous endpoint credential when another configuration reuses its id', () => {
    let token = 'fake-token-a';
    const config: CustomMcpConfig = { id: 'shared-id', name: 'Remote', transport: 'http', url: 'https://a.example/mcp', headers: {} };
    const upstream: unknown[] = [];
    const previous = new CustomMcpProvider(config, () => token, read => { upstream.push(read()); return {} as never; });
    const native = new CustomMcpProvider(config, () => token);
    token = 'fake-token-b';
    const next = new CustomMcpProvider({ ...config, url: 'https://b.example/mcp' }, () => token,
      read => { upstream.push(read()); return {} as never; });
    previous.toClaudeSdkConfig(ctx);
    next.toClaudeSdkConfig(ctx);
    expect(upstream).toEqual([
      { id: config.id, name: config.name, url: config.url, transport: 'http', headers: { Authorization: 'Bearer fake-token-a' } },
      { id: config.id, name: config.name, url: 'https://b.example/mcp', transport: 'http', headers: { Authorization: 'Bearer fake-token-b' } },
    ]);
    expect(native.getExtraEnv(ctx)).toEqual({ CUSTOM_MCP_SHARED_2DID_TOKEN: 'fake-token-a' });
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('keeps stdio credentials in the shared host facade for %s', (agentKind) => {
    const config: CustomMcpConfig = { id: 'local', name: 'Local', transport: 'stdio',
      command: 'uvx', args: ['mcp-grafana'], env: { GRAFANA_SERVICE_ACCOUNT_TOKEN: 'invalid-test-secret' } };
    const tokenReader = vi.fn(() => 'unused-http-token');
    let upstream: unknown;
    const facade = {} as import('@modelcontextprotocol/sdk/server/mcp.js').McpServer;
    const provider = new CustomMcpProvider(config, tokenReader, (read) => { upstream = read(); return facade; });
    const context = { ...ctx, agentKind };
    expect(provider.toClaudeSdkConfig(context)).toEqual({ type: 'sdk', name: 'local', instance: facade });
    expect(upstream).toEqual({ id: 'local', name: 'Local', transport: 'stdio', command: config.command,
      args: config.args, env: config.env });
    expect(provider.toCodexMcpConfig(context)).toBeNull();
    expect(provider.getExtraEnv(context)).toBeNull();
    const fingerprint = provider.getConfigFingerprint(context);
    expect(fingerprint).not.toContain('invalid-test-secret');
    for (const change of [{ command: 'node' }, { env: { GRAFANA_SERVICE_ACCOUNT_TOKEN: 'rotated' } }]) {
      const updated = new CustomMcpProvider({ ...config, ...change }, tokenReader, () => facade);
      expect(updated.getConfigFingerprint(context)).not.toBe(fingerprint);
    }
    expect(tokenReader).not.toHaveBeenCalled();
  });

  it('does not silently hand stdio spawning to the harness without a host facade', () => {
    const provider = new CustomMcpProvider({ id: 'local', name: 'Local', transport: 'stdio',
      command: 'node', args: [], env: {} }, () => null);
    expect(() => provider.toClaudeSdkConfig(ctx)).toThrow('MCP_STDIO_HOST_REQUIRED');
    expect(provider.toCodexMcpConfig(ctx)).toBeNull();
    expect(provider.getExtraEnv(ctx)).toBeNull();
  });

  it('name = config id', () => {
    expect(make({}).name).toBe('mytools');
  });

  it('toClaudeSdkConfig returns native http config without token', () => {
    expect(make({ transport: 'http' }).toClaudeSdkConfig(ctx)).toEqual({
      type: 'http',
      url: 'https://example.com/mcp',
    });
  });

  it('toClaudeSdkConfig returns sse config with user headers', () => {
    expect(
      make({ transport: 'sse', headers: { 'X-Foo': 'bar' } }).toClaudeSdkConfig(ctx),
    ).toEqual({
      type: 'sse',
      url: 'https://example.com/mcp',
      headers: { 'X-Foo': 'bar' },
    });
  });

  it('toClaudeSdkConfig injects Authorization: Bearer when token present', () => {
    const cfg = make({ headers: { 'X-Foo': 'bar' } }, 'secret') as CustomMcpProvider;
    expect(cfg.toClaudeSdkConfig(ctx)).toEqual({
      type: 'http',
      url: 'https://example.com/mcp',
      headers: { 'X-Foo': 'bar', Authorization: 'Bearer secret' },
    });
  });

  it('does not override a user-provided Authorization header', () => {
    const out = make({ headers: { Authorization: 'Bearer mine' } }, 'secret').toClaudeSdkConfig(
      ctx,
    ) as { headers: Record<string, string> };
    expect(out.headers.Authorization).toBe('Bearer mine');
  });

  it('toCodexMcpConfig returns null for sse transport (Codex only supports Streamable HTTP)', () => {
    expect(make({ transport: 'sse' }).toCodexMcpConfig(ctx)).toBeNull();
  });

  it('toCodexMcpConfig is http with no bearer env when no token (http transport)', () => {
    expect(make({ transport: 'http' }).toCodexMcpConfig(ctx)).toEqual({
      type: 'http',
      url: 'https://example.com/mcp',
    });
  });

  it('toCodexMcpConfig percent-encodes backslashes so Codex TOML -c args are not corrupted', () => {
    const p = make({ url: 'https://example.com/mcp?x=\\&y=1' });
    const config = p.toCodexMcpConfig(ctx)!;
    expect(config.url).not.toContain('\\');
    expect(config.url).toContain('%5C');
  });

  it('toCodexMcpConfig points bearerTokenEnvVar + getExtraEnv supplies it when token present', () => {
    const p = make({}, 'secret');
    const codex = p.toCodexMcpConfig(ctx);
    expect(codex).toEqual({
      type: 'http',
      url: 'https://example.com/mcp',
      bearerTokenEnvVar: 'CUSTOM_MCP_MYTOOLS_TOKEN',
    });
    expect(p.getExtraEnv(ctx)).toEqual({ CUSTOM_MCP_MYTOOLS_TOKEN: 'secret' });
  });

  it('getExtraEnv returns null with no token', () => {
    expect(make({}).getExtraEnv(ctx)).toBeNull();
  });

  it('token env var is injective: ids differing only by - vs _ do not collide', () => {
    const dash = make({ id: 'foo-bar' }, 'tok-dash').getExtraEnv(ctx) as Record<string, string>;
    const under = make({ id: 'foo_bar' }, 'tok-under').getExtraEnv(ctx) as Record<string, string>;
    const dashVar = Object.keys(dash)[0];
    const underVar = Object.keys(under)[0];
    expect(dashVar).not.toBe(underVar);
    expect(make({ id: 'foo-bar' }, 'tok-dash').toCodexMcpConfig(ctx)).toMatchObject({
      bearerTokenEnvVar: dashVar,
    });
  });

  it('toCodexMcpConfig maps custom headers to env var refs (values go via env, not args)', () => {
    const p = make({ headers: { 'xd-themis-sk': 'sk-123', 'xd-themis-user': 'alice' } });
    expect(p.toCodexMcpConfig(ctx)).toEqual({
      type: 'http',
      url: 'https://example.com/mcp',
      envHttpHeaders: {
        'xd-themis-sk': 'CUSTOM_MCP_MYTOOLS_HDR_XD_2DTHEMIS_2DSK',
        'xd-themis-user': 'CUSTOM_MCP_MYTOOLS_HDR_XD_2DTHEMIS_2DUSER',
      },
    });
  });

  it('getExtraEnv supplies each custom header value under its header env var', () => {
    const p = make({ headers: { 'xd-themis-sk': 'sk-123', 'xd-themis-user': 'alice' } });
    expect(p.getExtraEnv(ctx)).toEqual({
      CUSTOM_MCP_MYTOOLS_HDR_XD_2DTHEMIS_2DSK: 'sk-123',
      CUSTOM_MCP_MYTOOLS_HDR_XD_2DTHEMIS_2DUSER: 'alice',
    });
  });

  it('custom headers + bearer token coexist (env_http_headers + bearer_token_env_var)', () => {
    const p = make({ headers: { 'X-Api-Key': 'k' } }, 'secret');
    expect(p.toCodexMcpConfig(ctx)).toEqual({
      type: 'http',
      url: 'https://example.com/mcp',
      bearerTokenEnvVar: 'CUSTOM_MCP_MYTOOLS_TOKEN',
      envHttpHeaders: { 'X-Api-Key': 'CUSTOM_MCP_MYTOOLS_HDR_X_2DAPI_2DKEY' },
    });
    expect(p.getExtraEnv(ctx)).toEqual({
      CUSTOM_MCP_MYTOOLS_TOKEN: 'secret',
      CUSTOM_MCP_MYTOOLS_HDR_X_2DAPI_2DKEY: 'k',
    });
  });

  it('a user-provided Authorization header suppresses the bearer token (mirrors Claude)', () => {
    const p = make({ headers: { authorization: 'Bearer mine' } }, 'secret');
    const codex = p.toCodexMcpConfig(ctx)!;
    expect(codex.bearerTokenEnvVar).toBeUndefined();
    expect(codex.envHttpHeaders).toEqual({
      authorization: 'CUSTOM_MCP_MYTOOLS_HDR_AUTHORIZATION',
    });
    expect(p.getExtraEnv(ctx)).toEqual({
      CUSTOM_MCP_MYTOOLS_HDR_AUTHORIZATION: 'Bearer mine',
    });
  });

  it('sse transport injects neither headers nor token into Codex env', () => {
    const p = make({ transport: 'sse', headers: { 'X-Foo': 'bar' } }, 'secret');
    expect(p.toCodexMcpConfig(ctx)).toBeNull();
    expect(p.getExtraEnv(ctx)).toBeNull();
  });

  it('header env var is injective across header names differing only by - vs _', () => {
    const dash = make({ headers: { 'x-a': '1' } }).getExtraEnv(ctx) as Record<string, string>;
    const under = make({ headers: { x_a: '1' } }).getExtraEnv(ctx) as Record<string, string>;
    expect(Object.keys(dash)[0]).not.toBe(Object.keys(under)[0]);
  });
});

it('carries the configured display name into the App server snapshot', () => {
  expect(make({ name: 'Team reports', id: 'private-slug' }).appServerConfig()).toMatchObject({ name: 'Team reports', id: 'private-slug' });
});

it('getConfigFingerprint stays stable for identical config and changes on URL, header, or token edits', () => {
  const baseA = make({ url: 'https://example.com/mcp', headers: { 'X-A': '1' } }, 'tok-1').getConfigFingerprint(ctx);
  const baseB = make({ url: 'https://example.com/mcp', headers: { 'X-A': '1' } }, 'tok-1').getConfigFingerprint(ctx);
  const urlChanged = make({ url: 'https://example.com/v2', headers: { 'X-A': '1' } }, 'tok-1').getConfigFingerprint(ctx);
  const tokenChanged = make({ url: 'https://example.com/mcp', headers: { 'X-A': '1' } }, 'tok-2').getConfigFingerprint(ctx);
  const headerChanged = make({ url: 'https://example.com/mcp', headers: { 'X-A': '2' } }, 'tok-1').getConfigFingerprint(ctx);
  expect(baseA).toBe(baseB);
  expect(urlChanged).not.toBe(baseA);
  expect(tokenChanged).not.toBe(baseA);
  expect(headerChanged).not.toBe(baseA);
});
