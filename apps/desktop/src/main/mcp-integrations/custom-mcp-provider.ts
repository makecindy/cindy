import { hasAuthorizationHeader } from '../../shared/customMcp.js';
import {
  canonicalMcpFingerprint,
  type CodexHttpMcpServerConfig,
  type McpProvider,
  type McpProviderContext,
} from '@cindy/maker-core';

import type { CustomMcpConfig } from '../maker-host/custom-mcp-store.desktop.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AppServerConfig } from '../mcp-apps/connection.js';
import type { AppServerProxyOptions } from '../mcp-apps/serverProxy.js';

function tokenEnvVar(id: string): string {
  const encoded = id.replace(/[_-]/g, (c) => (c === '_' ? '_5F' : '_2D')).toUpperCase();
  return `CUSTOM_MCP_${encoded}_TOKEN`;
}

function encodeEnvSegment(raw: string): string {
  let out = '';
  for (const ch of raw) {
    out += /[A-Za-z0-9]/.test(ch)
      ? ch.toUpperCase()
      : `_${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

function headerEnvVar(id: string, headerName: string): string {
  return `CUSTOM_MCP_${encodeEnvSegment(id)}_HDR_${encodeEnvSegment(headerName)}`;
}

export type CustomMcpLiveConfigReader = (id: string) => CustomMcpConfig | null;
export class CustomMcpProvider implements McpProvider {
  readonly name: string;
  readonly displayName: string;
  readonly remoteCustomMcp = true;
  private readonly config: CustomMcpConfig;
  private readonly liveConfig?: CustomMcpLiveConfigReader;
  private readonly tokenReader: (id: string) => string | null;
  readonly supportsApps: boolean;
  private readonly appProxy?: (
    read: () => AppServerConfig,
    context: McpProviderContext,
    options?: AppServerProxyOptions,
  ) => McpServer;
  private readonly generation?: number;
  private readonly liveGeneration?: () => number | undefined;

  constructor(
    config: CustomMcpConfig,
    tokenReader: (id: string) => string | null,
    appProxy?: CustomMcpProvider['appProxy'],
    generation?: number,
    liveConfig?: CustomMcpLiveConfigReader,
    liveGeneration?: () => number | undefined,
    private readonly oauth?: AppServerConfig['oauth'] | ((config: CustomMcpConfig) => AppServerConfig['oauth']),
  ) {
    if (config.headersUnreadable) {
      throw new Error('Custom MCP header credentials are unreadable');
    }
    this.config = config;
    this.liveConfig = liveConfig;
    this.name = config.id;
    this.displayName = config.name.trim();
    this.tokenReader = tokenReader;
    this.appProxy = appProxy;
    this.generation = generation;
    this.liveGeneration = liveGeneration;
    this.supportsApps = Boolean(appProxy);
  }

  private currentConfig(): CustomMcpConfig | null {
    if (!this.liveConfig) return this.config;
    const live = this.liveConfig(this.config.id);
    return live && live.id === this.config.id ? live : null;
  }

  private oauthFor(config: CustomMcpConfig): AppServerConfig['oauth'] {
    return typeof this.oauth === 'function' ? this.oauth(config) : this.oauth;
  }

  appServerConfig(): AppServerConfig {
    const config = this.currentConfig();
    if (!config) throw new Error('MCP_APP_SERVER_REMOVED');
    const generation = this.liveGeneration?.() ?? this.generation;
    const oauth = this.oauthFor(config);
    return {
      id: config.id,
      name: config.name.trim(),
      url: config.url,
      transport: config.transport,
      headers: this.buildHeaders(config),
      ...(generation === undefined ? {} : { generation }),
      ...(oauth && { oauth }),
    };
  }

  getConfigFingerprint(_context: McpProviderContext): string {
    const generation = this.liveGeneration?.() ?? this.generation;
    const oauth = this.oauthFor(this.currentConfig() ?? this.config);
    return canonicalMcpFingerprint({
      id: this.config.id,
      name: this.displayName,
      url: this.config.url,
      transport: this.config.transport,
      headers: this.buildHeaders() ?? null,
      supportsApps: this.supportsApps,
      ...(generation === undefined ? {} : { generation }),
      ...(oauth?.read() && { oauth: true }),
    });
  }

  private buildHeaders(config: CustomMcpConfig = this.currentConfig() ?? this.config): Record<string, string> | undefined {
    const headers: Record<string, string> = { ...config.headers };
    const token = this.tokenReader(config.id);
    if (token && !hasAuthorizationHeader(headers)) {
      headers.Authorization = `Bearer ${token}`;
    }
    return Object.keys(headers).length > 0 ? headers : undefined;
  }

  toClaudeSdkConfig(_context: McpProviderContext): unknown {
    if (this.appProxy) {
      return {
        type: 'sdk',
        name: this.name,
        instance: this.appProxy(() => this.appServerConfig(), _context, { retainCapturedConfig: true }),
      };
    }
    const headers = this.buildHeaders();
    return {
      type: this.config.transport,
      url: this.config.url,
      ...(headers ? { headers } : {}),
    };
  }

  toCodexMcpConfig(_context: McpProviderContext): CodexHttpMcpServerConfig | null {
    if (this.appProxy) return null;
    const config = this.currentConfig() ?? this.config;
    if (config.transport === 'sse') return null;
    const headers = config.headers ?? {};
    const token = this.tokenReader(config.id);
    const useBearer = Boolean(token) && !hasAuthorizationHeader(headers);
    const envHttpHeaders: Record<string, string> = {};
    for (const name of Object.keys(headers)) {
      envHttpHeaders[name] = headerEnvVar(config.id, name);
    }
    return {
      type: 'http',
      url: new URL(config.url).href.replace(/\\/g, '%5C'),
      ...(useBearer ? { bearerTokenEnvVar: tokenEnvVar(config.id) } : {}),
      ...(Object.keys(envHttpHeaders).length > 0 ? { envHttpHeaders } : {}),
    };
  }

  getExtraEnv(_context: McpProviderContext): Record<string, string> | null {
    if (this.appProxy) return null;
    const config = this.currentConfig() ?? this.config;
    if (config.transport === 'sse') return null;
    const headers = config.headers ?? {};
    const token = this.tokenReader(config.id);
    const env: Record<string, string> = {};
    if (token && !hasAuthorizationHeader(headers)) {
      env[tokenEnvVar(config.id)] = token;
    }
    for (const [name, value] of Object.entries(headers)) {
      env[headerEnvVar(config.id, name)] = value;
    }
    return Object.keys(env).length > 0 ? env : null;
  }
}
