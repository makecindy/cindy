import fs from 'node:fs/promises';
import path from 'node:path';
import { DiscordOperationError, type DiscordIM } from '@cindy/im';
import {
  createWechatMcpServer,
  resolveLiziMcpSessionContext,
  type LiziMcpProvider,
  type LiziMcpSessionContext,
} from '@cindy/mcps';
import { getImOrchestrator } from '../../../desktop/src/main/im/shared/orchestrator.js';
import { asWechatIlinkError } from '@cindy/wechat-ilink';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { createPluginRegistry } from '../../../desktop/src/main/maker-host/plugins/index.js';
import { createDiscordMcpServer } from '../../../desktop/src/main/mcp-integrations/discordMcpServer.js';
import { gateBuiltinMcpProviders } from '../../../desktop/src/main/mcp-integrations/provider-gate.js';
import { createTelegramBotMcpServer } from '../../../desktop/src/main/mcp-integrations/telegramBotMcpServer.js';
import { hasImChannelVendorOptions } from '../../../desktop/src/shared/botImConnection.js';
import {
  createHostImChannelCaller,
  HostImCallerError,
  SELF_ZONE_IM_CHANNEL_SOURCES,
  type HostImCallerPorts,
  type HostImChannelCaller,
} from './im-channel-caller.js';

export interface HostWechatImLike {
  getActivePeerIdForSession(sessionId: string | undefined): string | null;
  getMostRecentPeerId(): Promise<string | null>;
  sendText(
    userId: string,
    text: string,
    opts?: { assertCurrent?: () => void },
  ): Promise<{ messageId: string }>;
  sendFile(
    userId: string,
    absPath: string,
    displayName?: string,
    opts?: {
      assertCurrent?: () => void;
      expectedFileIdentity?: { realPath: string; dev: bigint; ino: bigint };
    },
  ): Promise<{ ok: boolean; messageId?: string; reason?: string }>;
}

export type HostDiscordImLike = Pick<
  DiscordIM,
  'captureTools' | 'getStatus' | 'getFinalTextDeliveryStatus' | 'botContextId'
>;

export interface HostImChannelMcpPorts extends HostImCallerPorts {
  caller?: HostImChannelCaller;
  getWechatIm?: () => HostWechatImLike | null;
  getPersonalDiscordIm?: (check: () => void) => { im: HostDiscordImLike; assertCurrent(): void } | null;
  getPluginRegistry?: typeof createPluginRegistry;
}

function isWechatImLike(value: unknown): value is HostWechatImLike {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.getActivePeerIdForSession === 'function'
    && typeof candidate.getMostRecentPeerId === 'function'
    && typeof candidate.sendText === 'function'
    && typeof candidate.sendFile === 'function'
  );
}

export function readHostWechatIm(): HostWechatImLike | null {
  const im = getImOrchestrator('wechat')?.adapter.im;
  return isWechatImLike(im) ? im : null;
}

function readWechatPeerId(ctx: LiziMcpSessionContext): string | null {
  const raw = ctx.vendorOptions?.wechatPeerId;
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

async function isOutsideWorkingDir(absPath: string, workingDir: string | undefined): Promise<boolean> {
  if (!workingDir) return true;
  try {
    const [rootReal, fileReal] = await Promise.all([fs.realpath(workingDir), fs.realpath(absPath)]);
    const relative = path.relative(rootReal, fileReal);
    return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  } catch {
    return true;
  }
}

function mapDiscordCallerError(error: unknown): DiscordOperationError {
  if (error instanceof DiscordOperationError) return error;
  if (error instanceof HostImCallerError) {
    switch (error.code) {
      case 'CALLER_UNAVAILABLE':
        return new DiscordOperationError('DISCORD_CALLER_UNAVAILABLE');
      case 'PERMISSION_DENIED':
        return new DiscordOperationError('DISCORD_TRIGGER_TRANSPORT_REQUIRED');
      case 'HOST_HOLD':
      case 'CALLER_CHANGED':
      case 'SCOPE_UNAVAILABLE':
        return new DiscordOperationError('DISCORD_CALLER_CHANGED');
    }
  }
  return new DiscordOperationError('DISCORD_CALLER_CHANGED');
}

export function createHostImChannelMcpProviders(ports: HostImChannelMcpPorts): {
  readonly caller: HostImChannelCaller;
  readonly providers: LiziMcpProvider[];
} {
  const caller = ports.caller ?? createHostImChannelCaller(ports);
  const getWechatIm = ports.getWechatIm ?? readHostWechatIm;
  const getPluginRegistry = ports.getPluginRegistry ?? createPluginRegistry;
  const wechatLogger = createLogger('mcp/cindy_wechat');

  async function resolveWechatAccess(
    ctx: LiziMcpSessionContext,
  ): Promise<{ im: HostWechatImLike; peerId: string | null; assertCurrent: () => void }> {
    const rawScope = caller.readChannelScope(ctx);
    if (rawScope) {
      if (rawScope.channel !== 'wechat') {
        throw new HostImCallerError('SCOPE_UNAVAILABLE', 'cindy_wechat cannot be used during another channel turn.');
      }
      const active = caller.captureActiveChannelScope(ctx, 'wechat');
      if (!active) {
        throw new HostImCallerError('SCOPE_UNAVAILABLE', 'Active WeChat channel scope is unavailable.');
      }
      if (!active.scope.requesterIsOwner) {
        throw new HostImCallerError('PERMISSION_DENIED', 'WeChat guest turns cannot use cindy_wechat.');
      }
      const im = getWechatIm();
      const assertCurrent = () => {
        active.assertCurrent();
        if (im && getWechatIm() !== im) {
          throw new HostImCallerError('CALLER_CHANGED', 'WeChat runtime changed.');
        }
      };
      assertCurrent();
      if (!im) {
        return { im: null as unknown as HostWechatImLike, peerId: null, assertCurrent };
      }
      return { im, peerId: active.scope.laneUserId || null, assertCurrent };
    }

    const personal = await caller.authorizePersonalCapability(ctx, 'outboundIm', {
      allowedSources: SELF_ZONE_IM_CHANNEL_SOURCES,
    });
    const im = getWechatIm();
    const assertCurrent = () => {
      personal.assertCurrent();
      if (im && getWechatIm() !== im) {
        throw new HostImCallerError('CALLER_CHANGED', 'WeChat runtime changed.');
      }
    };
    assertCurrent();
    if (!im) {
      return { im: null as unknown as HostWechatImLike, peerId: null, assertCurrent };
    }
    const peerId =
      readWechatPeerId(ctx)
      ?? im.getActivePeerIdForSession(ctx.sessionId)
      ?? (await im.getMostRecentPeerId());
    assertCurrent();
    return { im, peerId, assertCurrent };
  }

  const rawWechatProvider: LiziMcpProvider = {
    name: 'cindy_wechat',
    toClaudeSdkConfig: (ctx) => ({
      type: 'sdk',
      name: 'cindy_wechat',
      instance: createWechatMcpServer({
        getActivePeerIdForSession: (sessionId) => getWechatIm()?.getActivePeerIdForSession(sessionId) ?? null,
        getMostRecentPeerId: async () => (await getWechatIm()?.getMostRecentPeerId()) ?? null,
        getPeerId: async () => {
          const current = resolveLiziMcpSessionContext(ctx);
          const access = await resolveWechatAccess(current);
          return access.peerId;
        },
        getWorkingDir: () => {
          const current = resolveLiziMcpSessionContext(ctx);
          return current.remoteHostId ? undefined : current.workingDir;
        },
        sendMessage: async (peerId, text) => {
          const current = resolveLiziMcpSessionContext(ctx);
          try {
            const access = await resolveWechatAccess(current);
            access.assertCurrent();
            if (!access.im || !access.peerId || access.peerId !== peerId) {
              return { ok: false, reason: 'PERMISSION_DENIED' };
            }
            const { messageId } = await access.im.sendText(peerId, text, {
              assertCurrent: access.assertCurrent,
            });
            access.assertCurrent();
            return { ok: true, messageId };
          } catch (error) {
            if (error instanceof HostImCallerError) {
              return { ok: false, reason: error.code };
            }
            const safe = asWechatIlinkError(error);
            const reason = safe.code === 'SEND_REJECTED'
              ? safe.ret === undefined ? 'SEND_REJECTED' : `SEND_REJECTED:${safe.ret}`
              : 'SEND_FAIL';
            const detail = safe.code === 'SEND_REJECTED'
              ? reason
              : (error instanceof Error ? error.message : String(error));
            wechatLogger.warn(
              'sendMessage failed target=...%s detail=%s',
              peerId.slice(-8),
              detail,
            );
            return { ok: false, reason };
          }
        },
        sendFile: async (peerId, absPath, displayName) => {
          const current = resolveLiziMcpSessionContext(ctx);
          try {
            const access = await resolveWechatAccess(current);
            access.assertCurrent();
            if (!access.im || !access.peerId || access.peerId !== peerId) {
              return { ok: false, reason: 'PERMISSION_DENIED' };
            }
            if (current.remoteHostId) {
              return { ok: false, reason: 'FILE_ACCESS_DENIED' };
            }
            const realPath = await fs.realpath(absPath);
            const preStat = await fs.stat(realPath, { bigint: true });
            if (!preStat.isFile()) {
              return { ok: false, reason: 'FILE_ACCESS_DENIED' };
            }
            const expectedFileIdentity = { realPath, dev: preStat.dev, ino: preStat.ino };
            if (await isOutsideWorkingDir(realPath, current.workingDir)) {
              const allowed = await caller.authorizeSessionPath(
                current,
                realPath,
                'cindy_wechat.send_file',
                'read',
              );
              if (!allowed) {
                return { ok: false, reason: 'FILE_ACCESS_DENIED' };
              }
            }
            access.assertCurrent();
            const result = await access.im.sendFile(peerId, realPath, displayName, {
              assertCurrent: access.assertCurrent,
              expectedFileIdentity,
            });
            access.assertCurrent();
            if (!result.ok) {
              wechatLogger.warn(
                'sendFile failed target=...%s reason=%s',
                peerId.slice(-8),
                result.reason ?? 'unknown',
              );
            }
            return result;
          } catch (error) {
            if (error instanceof HostImCallerError) {
              return { ok: false, reason: error.code };
            }
            wechatLogger.warn(
              'sendFile failed target=...%s detail=%s',
              peerId.slice(-8),
              error instanceof Error ? error.message : String(error),
            );
            return { ok: false, reason: 'SEND_FAIL' };
          }
        },
        logger: wechatLogger,
      }),
    }),
  };

  const [wechatProvider] = gateBuiltinMcpProviders([rawWechatProvider], getPluginRegistry);

  const discordProvider: LiziMcpProvider = {
    name: 'cindy_discord',
    capability: {
      title: 'Discord',
      description: 'Use the already configured Discord bot: allowed channels and threads, history, search, messages, reactions and attachments.',
      source: 'builtin',
      discovery: { tool: 'list_tools' },
    },
    isEnabled: () => true,
    toClaudeSdkConfig: (ctx) => ({
      type: 'sdk',
      name: 'cindy_discord',
      instance: createDiscordMcpServer({
        getSessionContext: () => resolveLiziMcpSessionContext(ctx),
        captureScopeGuard: (context) => {
          let guard: () => void;
          try {
            guard = caller.captureActiveScopeGuard(context, 'discord');
          } catch (error) {
            throw mapDiscordCallerError(error);
          }
          return () => {
            try {
              guard();
            } catch (error) {
              throw mapDiscordCallerError(error);
            }
          };
        },
        personalAccess: async (context) => {
          let access;
          try {
            access = await caller.authorizePersonalCapability(context, 'discordPersonal');
          } catch (error) {
            throw mapDiscordCallerError(error);
          }
          let bound: { im: HostDiscordImLike; assertCurrent(): void } | null;
          try {
            bound = ports.getPersonalDiscordIm?.(access.assertCurrent) ?? null;
          } catch (error) {
            throw mapDiscordCallerError(error);
          }
          if (!bound) {
            throw new DiscordOperationError('DISCORD_NOT_CONNECTED');
          }
          const assertCurrent = () => {
            try {
              access.assertCurrent();
              bound!.assertCurrent();
            } catch (error) {
              throw mapDiscordCallerError(error);
            }
          };
          assertCurrent();
          return { im: bound.im, assertCurrent };
        },
        authorizeFile: (context, file) =>
          caller.authorizeSessionPath(context, file, 'cindy_discord.send_file', 'read'),
      }),
    }),
  };

  const telegramProvider: LiziMcpProvider = {
    name: 'cindy_telegram_bot',
    isEnabled: (ctx) =>
      hasImChannelVendorOptions(ctx.vendorOptions, 'telegram')
      || ((ctx.agentKind === 'codex' || ctx.agentKind === 'pi') && !ctx.workingDir),
    toClaudeSdkConfig: (ctx) => ({
      type: 'sdk',
      name: 'cindy_telegram_bot',
      instance: createTelegramBotMcpServer({
        getSessionContext: () => resolveLiziMcpSessionContext(ctx),
        captureScopeGuard: (context) => caller.captureActiveScopeGuard(context, 'telegram'),
        authorizeFile: (context, file, operation) =>
          caller.authorizeSessionPath(context, file, 'cindy_telegram_bot.send_media', operation),
      }),
    }),
  };

  return {
    caller,
    providers: [wechatProvider!, discordProvider, telegramProvider],
  };
}
