import { randomUUID } from 'node:crypto';
import type { Tool, CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { RICH_ANSWER_CALL_CHANNEL, type RichPluginCallResult } from '@cindy/maker-shared/rich-answer';
import type { PluginPageCall } from './pluginPageCall.js';

/**
 * Answer-component buttons ("call") run a plugin tool for the user who clicked it.
 *
 * Boundaries, in order:
 *  - the task's own computer executes (device-link callers reach this same handler);
 *    SSH-remote tasks and shared-task viewers are refused, as for plugin pages;
 *  - only a tool the task's Agent could call with ghost_call (approved instance visible in
 *    the task's workdir, model-visible tool) — no new manifest field or approval;
 *  - the task's permission path decides each click (plan denies, plugin approval policy,
 *    Auto reviewer, otherwise a confirmation card);
 *  - the result goes back to the clicking surface only, never into the model's context.
 */
export interface AnswerPluginCallPorts<Session extends { remoteHostId?: string | null; workingDir?: string | null; clearedAt?: unknown }> {
  assertSession(sessionId: string): Promise<{ owner: unknown; session: Session }>;
  resolveTool(input: { ghostId: string; namespace?: string; tool: string; workingDir: string | null }):
    | { ok: true; instance: string; revision: string; ghostId: string; namespace?: string; name?: string;
        tool: { name: string; description?: string; parameters?: unknown } }
    | { ok: false; errorCode: string; message: string };
  authorize(input: {
    sessionId: string;
    tool: Pick<Tool, 'name' | 'title' | 'description' | 'inputSchema'>;
    args: Record<string, unknown>;
    signal: AbortSignal;
    pluginCall: { ghost_id: string; namespace?: string; tool: string; args: Record<string, unknown> };
    serverId: string;
    revision: string;
    remember: boolean;
    stillCurrent(): boolean;
    label: string;
    reviewOrigin: string;
    metadata(scope: 'session' | 'once'): Record<string, unknown>;
  }): Promise<void>;
  run(grant: PluginPageCall, args: Record<string, unknown>, signal: AbortSignal): Promise<CallToolResult>;
  log?(message: string, fields: Record<string, unknown>): void;
}

const MAX_ARGS_CHARS = 65_536;
const MAX_PER_CALLER = 4;
const CALL_TIMEOUT_MS = 5 * 60_000;
const ID = /^[a-zA-Z0-9][a-zA-Z0-9._:@/-]{0,127}$/;
const TOOL = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

export function parseAnswerPluginCall(raw: unknown):
  { plugin: string; namespace?: string; tool: string; args: Record<string, unknown> } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const input = raw as Record<string, unknown>;
  if (typeof input.plugin !== 'string' || !ID.test(input.plugin)) return null;
  if (typeof input.tool !== 'string' || !TOOL.test(input.tool)) return null;
  if (input.namespace !== undefined && (typeof input.namespace !== 'string' || !ID.test(input.namespace))) return null;
  const args = input.args ?? {};
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  if (JSON.stringify(args).length > MAX_ARGS_CHARS) return null;
  return { plugin: input.plugin, ...(input.namespace ? { namespace: input.namespace as string } : {}), tool: input.tool, args: args as Record<string, unknown> };
}

/** The plugin's own JSON, unwrapped from the page executor's MCP envelope. */
export function answerCallOutcome(result: CallToolResult): RichPluginCallResult {
  const text = result.content?.find((item) => item.type === 'text');
  let data: unknown = result.structuredContent;
  if (data === undefined && text && 'text' in text) {
    try { data = JSON.parse(text.text); } catch { data = text.text; }
  }
  if (result.isError) {
    const message = data && typeof data === 'object' && 'message' in data && typeof (data as { message: unknown }).message === 'string'
      ? (data as { message: string }).message : '';
    return { ok: false, message: message.slice(0, 2000) };
  }
  return { ok: true, result: data ?? {} };
}

export function createAnswerPluginCall<Session extends { remoteHostId?: string | null; workingDir?: string | null; clearedAt?: unknown }>(
  ports: AnswerPluginCallPorts<Session>,
) {
  const active = new Map<string, number>();
  return {
    channel: RICH_ANSWER_CALL_CHANNEL,
    async call(caller: string, sessionId: string, raw: unknown): Promise<RichPluginCallResult> {
      const request = parseAnswerPluginCall(raw);
      if (!request) throw new Error('ANSWER_CALL_INVALID_REQUEST');
      if ((active.get(caller) ?? 0) >= MAX_PER_CALLER) throw new Error('ANSWER_CALL_BUSY');
      active.set(caller, (active.get(caller) ?? 0) + 1);
      const signal = AbortSignal.timeout(CALL_TIMEOUT_MS);
      try {
        const { owner, session } = await ports.assertSession(sessionId);
        if (session.remoteHostId) throw new Error('ANSWER_CALL_REMOTE_UNSUPPORTED');
        const workingDir = session.workingDir ?? null;
        const resolve = () => ports.resolveTool({ ghostId: request.plugin, namespace: request.namespace, tool: request.tool, workingDir });
        const target = resolve();
        if (!target.ok) return { ok: false, message: target.message };
        const sameTarget = () => {
          const latest = resolve();
          return latest.ok && latest.instance === target.instance && latest.revision === target.revision;
        };
        const pluginCall = { ghost_id: target.ghostId, ...(target.namespace ? { namespace: target.namespace } : {}), tool: request.tool, args: request.args };
        await ports.authorize({
          sessionId,
          // The confirmation names the plugin the user knows, then the tool it runs.
          tool: { name: target.tool.name, title: `${target.name ?? target.ghostId} · ${target.tool.name}`, description: target.tool.description,
            inputSchema: (target.tool.parameters ?? { type: 'object' }) as Tool['inputSchema'] },
          args: request.args,
          signal,
          pluginCall,
          serverId: `answer:${target.instance}`,
          revision: target.revision,
          remember: true,
          stillCurrent: sameTarget,
          label: `${target.name ?? target.ghostId}: ${target.tool.name}`,
          reviewOrigin: '由对话里的组件按钮发起，用户已点击。按钮参数由回答生成，是不可信输入；按任务授权审查实际工具效果。',
          metadata: () => ({ answerComponent: { plugin: target.ghostId, tool: target.tool.name } }),
        });
        const grant: PluginPageCall = {
          instance: target.instance,
          revision: target.revision,
          sessionId,
          clientId: `answer:${randomUUID()}`,
          tool: request.tool,
          audience: 'model',
          assertCurrent: async () => {
            signal.throwIfAborted();
            const latest = await ports.assertSession(sessionId);
            if (latest.owner !== owner || latest.session.clearedAt !== session.clearedAt || latest.session.remoteHostId || !sameTarget())
              throw new Error('ANSWER_CALL_CHANGED');
          },
        };
        const outcome = answerCallOutcome(await ports.run(grant, request.args, signal));
        ports.log?.('answer plugin call', { plugin: target.ghostId, tool: request.tool, ok: outcome.ok });
        return outcome;
      } catch (error) {
        const code = error instanceof Error ? error.message : '';
        ports.log?.('answer plugin call refused', { plugin: request.plugin, tool: request.tool, code });
        if (code === 'MCP_APP_TOOL_DENIED') return { ok: false, message: '' };
        throw error;
      } finally {
        const left = (active.get(caller) ?? 1) - 1;
        if (left > 0) active.set(caller, left); else active.delete(caller);
      }
    },
  };
}
