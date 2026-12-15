import { createHash } from 'node:crypto';
import { MCP_APP_CINDY_LINKS, MCP_APP_VIEW_PACKAGE_BLOCK_BYTES, MCP_APP_VIEW_PACKAGE_MAX_BYTES, mcpAppSdkCacheText } from '../../shared/mcpApps.js';
import { z } from 'zod';
import { McpUiHostContextSchema } from '@modelcontextprotocol/ext-apps/app-bridge';
import type { McpAppsHost } from './host.js';
import type { McpAppDocument, McpAppSandboxView } from '../../shared/mcpApps.js';
import { isMcpAppLinkAuthorizationCurrent } from '../../shared/mcpApps.js';
import { MCP_APPS_MAX_BYTES, safeAppLink } from './protocol.js';
import type { McpAppResourceBinding } from './host.js';
import type { parseMcpAppCindyLink, openMcpAppCindyLink } from './cindyLinks.js';

const id = z.string().min(1).max(256);
type ParseCindyLink = typeof parseMcpAppCindyLink;
export const mcpAppOperationSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('open'), clientId: id, openId: id.optional(), sdkCacheHashes: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(8).optional(), context: McpUiHostContextSchema.default({}), viewPackage: z.literal(1).optional() }),
  z.object({ op: z.literal('open-session'), openId: id.optional(),
    sdkCacheHashes: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(8).optional(),
    context: McpUiHostContextSchema.default({}), viewPackage: z.literal(1).optional() }).strict(),
  z.object({ op: z.literal('package-read'), viewId: id, ticket: z.string().uuid(),
    offset: z.number().int().nonnegative().max(MCP_APP_VIEW_PACKAGE_MAX_BYTES - 1).multipleOf(MCP_APP_VIEW_PACKAGE_BLOCK_BYTES) }).strict(),
  z.object({ op: z.literal('package-ready'), viewId: id, ticket: z.string().uuid() }).strict(),
  z.object({ op: z.literal('open-resource'), source: z.object({ instanceId: id, viewId: id,
    composerAction: z.object({ id: z.string().uuid(), contributionId: id }).strict().optional(),
  }), openId: id.optional(),
    sdkCacheHashes: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(8).optional(),
    context: McpUiHostContextSchema.default({}), viewPackage: z.literal(1).optional() }),
  z.object({ op: z.literal('cancel-open'), openId: id }),
  z.object({ op: z.literal('message'), viewId: id, message: z.unknown() }),
  z.object({ op: z.literal('poll'), viewId: id, after: z.number().int().nonnegative().default(0) }),
  z.object({ op: z.literal('context'), viewId: id, context: McpUiHostContextSchema }),
  z.object({ op: z.literal('teardown'), viewId: id, alreadyNotified: z.boolean().default(false), retentionRelease: z.literal(true).optional() }),
  z.object({ op: z.literal('suspend'), viewId: id, windowHidden: z.literal(true).optional() }),
  z.object({ op: z.literal('resume'), viewId: id }),
  z.object({ op: z.literal('wait-for-retention-release'), viewId: id, offscreenSince: z.number().int().positive(), lastInteractionAt: z.number().int().nonnegative().optional(), windowHidden: z.literal(true).optional() }),
  z.object({
    op: z.literal('display-mode'),
    viewId: id,
    mode: z.enum(['inline', 'fullscreen', 'pip']),
  }),
  z.object({ op: z.literal('link-result'), viewId: id, linkId: id, success: z.boolean() }),
  z.object({ op: z.literal('authorize-link'), viewId: id, linkId: id }),
  z.object({ op: z.literal('mount-remote'), document: z.unknown() }),
  z.object({ op: z.literal('unmount-remote'), viewId: id }),
  z.object({ op: z.literal('open-link'), viewId: id, url: z.string().max(8192) }),
]);
interface LocalViewDeps {
  supply(document: McpAppDocument, caller: string, hostContext: Record<string, unknown>): void;
  resource?(source: Extract<z.infer<typeof mcpAppOperationSchema>, { op: 'open-resource' }>['source'], openId?: string): Promise<McpAppResourceBinding>;
}
export async function handleMcpAppFrameOperation(
  host: McpAppsHost, caller: string, sessionId: string | null, viewId: string, raw: unknown,
  openLink: (url: string) => Promise<void>,
  cindy?: { parse: typeof parseMcpAppCindyLink; open: typeof openMcpAppCindyLink },
): Promise<unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('MCP_APP_INVALID_REQUEST');
  const input = raw as Record<string, unknown>;
  if (input.op === 'open-link') {
    const linkId = id.safeParse(input.linkId);
    if (typeof input.url !== 'string' || input.url.length > 8192 || !linkId.success)
      throw new Error('MCP_APP_INVALID_LINK');
    const target = cindy?.parse(input.url);
    const url = target?.url ?? safeAppLink(input.url);
    const requestedAt = performance.now();
    const authorization = await host.authorizeLink(caller, sessionId, viewId, linkId.data, url);
    if (!isMcpAppLinkAuthorizationCurrent(authorization, performance.now() - requestedAt))
      throw new Error('MCP_APP_LINK_NOT_AUTHORIZED');
    if (target && cindy) cindy.open(target);
    else await openLink(url);
    return {};
  }
  if (!['message', 'poll', 'link-result'].includes(String(input.op))) throw new Error('MCP_APP_INVALID_REQUEST');
  return handleMcpAppOperation(host, caller, sessionId, { ...input, viewId });
}
export async function handleMcpAppOperation(
  host: McpAppsHost,
  caller: string,
  sessionId: string | null,
  raw: unknown,
  local?: LocalViewDeps,
  sessionPage?: (sessionId: string) => Promise<McpAppResourceBinding>,
  parseCindyLink?: ParseCindyLink,
  sameAccountRemote = false,
  remoteResource?: (
    sessionId: string,
    source: { instanceId: string; viewId: string },
  ) => Promise<McpAppResourceBinding>,
): Promise<unknown> {
  if (
    (sessionId !== null && !id.safeParse(sessionId).success) ||
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    Buffer.byteLength(JSON.stringify(raw)) > MCP_APPS_MAX_BYTES
  )
    throw new Error('MCP_APP_INVALID_REQUEST');
  const parsed = mcpAppOperationSchema.safeParse(raw);
  if (!parsed.success) throw new Error('MCP_APP_INVALID_REQUEST');
  const input = parsed.data;
  switch (input.op) {
    case 'open-session':
    case 'open': {
      if (sessionId === null) throw new Error('MCP_APP_SESSION_UNAVAILABLE');
      const { [MCP_APP_CINDY_LINKS]: cindyLinks, ...context } = input.context;
      const resolveSdkRef = !local && input.sdkCacheHashes?.length
        ? (sdk: NonNullable<McpAppDocument['sdk']>) => {
          const hash = createHash('sha256').update(mcpAppSdkCacheText(sdk)).digest('hex');
          return input.sdkCacheHashes!.includes(hash) ? hash : undefined;
        } : undefined;
      if (input.op === 'open-session' && !sessionPage) throw new Error('MCP_APP_SESSION_UNAVAILABLE');
      const acceptsViewPackage = sameAccountRemote && input.viewPackage === 1;
      const document = input.op === 'open-session'
        ? await host.openResource(caller, sessionId, await sessionPage!(sessionId), context, input.openId, resolveSdkRef, acceptsViewPackage)
        : await host.open(caller, sessionId, input.clientId, context, input.openId, resolveSdkRef, acceptsViewPackage);
      if (parseCindyLink && (local || cindyLinks === true))
        host.allowCindyLinks(caller, sessionId, document.viewId, url => parseCindyLink(url)?.url);
      if (!local) return document;
      local.supply(document, caller, context);
      return { viewId: document.viewId, transport: 'sandbox', prefersBorder: document.prefersBorder,
        ...(document.readyWhen ? { readyWhen: document.readyWhen } : {}) } satisfies McpAppSandboxView;
    }
    case 'package-read':
    case 'package-ready':
      if (!sameAccountRemote || sessionId === null) throw new Error('MCP_APP_OWNER_ONLY');
      return host.viewPackageOperation(caller, sessionId, input.viewId, input.ticket,
        input.op === 'package-read' ? input.offset : undefined);
    case 'open-resource': {
      if (local?.resource) {
        if (input.source.composerAction && !input.openId) throw new Error('MCP_APP_INVALID_REQUEST');
        const binding = input.source.composerAction
          ? await local.resource(input.source, input.openId)
          : await local.resource(input.source);
        const document = await host.openResource(caller, sessionId, binding, input.context, input.openId);
        if (parseCindyLink) host.allowCindyLinks(caller, sessionId, document.viewId, url => parseCindyLink(url)?.url);
        local.supply(document, caller, input.context as Record<string, unknown>);
        return { viewId: document.viewId, transport: 'sandbox', prefersBorder: document.prefersBorder } satisfies McpAppSandboxView;
      }
      if (local || !sameAccountRemote || !remoteResource || sessionId === null || input.source.composerAction)
        throw new Error('MCP_APP_OWNER_ONLY');
      const { [MCP_APP_CINDY_LINKS]: cindyLinks, ...context } = input.context;
      const resolveSdkRef = input.sdkCacheHashes?.length
        ? (sdk: NonNullable<McpAppDocument['sdk']>) => {
          const hash = createHash('sha256').update(mcpAppSdkCacheText(sdk)).digest('hex');
          return input.sdkCacheHashes!.includes(hash) ? hash : undefined;
        } : undefined;
      const acceptsViewPackage = sameAccountRemote && input.viewPackage === 1;
      const binding = await remoteResource(sessionId, { instanceId: input.source.instanceId, viewId: input.source.viewId });
      const document = await host.openResource(caller, sessionId, binding, context, input.openId, resolveSdkRef, acceptsViewPackage);
      if (parseCindyLink && cindyLinks === true)
        host.allowCindyLinks(caller, sessionId, document.viewId, url => parseCindyLink(url)?.url);
      return document;
    }
    case 'cancel-open':
      await host.cancelOpen(caller, sessionId, input.openId);
      return {};
    case 'message':
      if (local) throw new Error('MCP_APP_FRAME_REQUIRED');
      await host.dispatch(caller, sessionId, input.viewId, input.message);
      return {};
    case 'poll':
      if (local) throw new Error('MCP_APP_FRAME_REQUIRED');
      return await host.poll(caller, sessionId, input.viewId, input.after);
    case 'context':
      host.context(caller, sessionId, input.viewId, input.context);
      return {};
    case 'teardown':
      if (input.retentionRelease && !local) throw new Error('MCP_APP_OWNER_ONLY');
      await host.teardown(caller, sessionId, input.viewId, input.alreadyNotified, ...(input.retentionRelease ? [true] as const : []));
      return {};
    case 'suspend':
      if (!local) throw new Error('MCP_APP_OWNER_ONLY');
      await host.setSuspended(caller, sessionId, input.viewId, true, ...(input.windowHidden ? [true] as const : []));
      return {};
    case 'wait-for-retention-release':
      if (!local) throw new Error('MCP_APP_OWNER_ONLY');
      return host.waitForRetentionRelease(caller, sessionId, input.viewId, input.offscreenSince, input.windowHidden, input.lastInteractionAt);
    case 'resume':
      if (!local) throw new Error('MCP_APP_OWNER_ONLY');
      await host.setSuspended(caller, sessionId, input.viewId, false);
      return {};
    case 'display-mode':
      host.displayMode(caller, sessionId, input.viewId, input.mode);
      return {};
    case 'authorize-link':
      if (local) throw new Error('MCP_APP_FRAME_REQUIRED');
      return await host.authorizeLink(caller, sessionId, input.viewId, input.linkId);
    case 'link-result':
      if (local) throw new Error('MCP_APP_FRAME_REQUIRED');
      host.linkResult(caller, sessionId, input.viewId, input.linkId, input.success);
      return {};
    case 'mount-remote':
    case 'unmount-remote':
    case 'open-link':
      if (local) throw new Error('MCP_APP_FRAME_REQUIRED');
      break;
  }
  throw new Error('MCP_APP_INVALID_REQUEST');
}
