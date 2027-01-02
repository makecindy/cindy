import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { buildErrorTextResult, buildTextResult } from './_shared.js';
import { classifyLspError } from './errors.js';
import type { LspMcpDeps } from '../types.js';

export type LspToolContentBlock = { type: 'text'; text: string };

export interface LspToolResult {
  content: LspToolContentBlock[];
  isError?: boolean;
  [k: string]: unknown;
}

export class LspToolRegistry {
  constructor(
    private readonly server: McpServer,
    readonly deps: LspMcpDeps,
  ) {}

  register<T extends z.ZodRawShape>(def: {
    name: string;
    description: string;
    inputShape: T;
    handler(args: { [K in keyof T]: z.infer<T[K]> }, signal?: AbortSignal): Promise<string>;
  }): void {
    const registerTool = this.server.tool.bind(this.server) as (...args: unknown[]) => unknown;
    registerTool(def.name, def.description, def.inputShape, async (args: unknown, extra?: { signal?: AbortSignal }) => {
      try {
        const text = await def.handler(args as { [K in keyof T]: z.infer<T[K]> }, extra?.signal);
        return buildTextResult(text);
      } catch (err) {
        const { code, message } = classifyLspError(err);
        return buildErrorTextResult(code, message);
      }
    });
  }
}
