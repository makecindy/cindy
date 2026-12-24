import fs from 'node:fs/promises';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { LiziMcpSessionContext } from '@cindy/mcps';
import { readChannelToolScope, type IMessageToolScope } from '../im/shared/channelToolScope';

export function createIMessageMcpServer(deps: { getSessionContext(): LiziMcpSessionContext;
  sendDirectDelivery?(context: LiziMcpSessionContext, targetSessionId: string, text: string): Promise<{ messageId: string }>;
  laneScope?(context: LiziMcpSessionContext): Promise<IMessageToolScope | null>;
}): McpServer {
  const server = new McpServer({ name: 'cindy_imessage', version: '1.0.0' });
  const result = (value: unknown, isError = false) => ({
    content: [{ type: 'text' as const, text: JSON.stringify(value) }], ...(isError ? { isError: true } : {}),
  });
  const scoped = async (chatId: string | undefined, run: (scope: IMessageToolScope, target: string) => Promise<unknown>, failure?: string) => {
    const context = deps.getSessionContext();
    const inbound = readChannelToolScope(context);
    const scope = inbound ?? await deps.laneScope?.(context).catch(() => null) ?? null;
    if (scope?.channel !== 'imessage') return result({ error: 'NO_ACTIVE_IMESSAGE_SCOPE', hint: 'For owner-requested delivery from a companion main chat, use send_to_private_chat with the explicitly selected iMessage session.' }, true);
    const target = chatId ?? scope.chatId;
    if (target !== scope.chatId && (!scope.requesterIsOwner || scope.chatKind !== 'direct')) {
      return result({ error: 'PERMISSION_DENIED' }, true);
    }
    if (!scope.im.listChats().some(chat => chat.guid === target)) return result({ error: 'CHAT_NOT_CONNECTED' }, true);
    try { scope.assertCurrent?.(); return result(await run(scope, target)); }
    catch { return result(failure ? { error: failure } : { error: 'IMESSAGE_OPERATION_FAILED', message: '操作未确认完成。发送失败时请先查聊天记录，避免重复发送。' }, true); }
  };
  const chat = z.string().max(512).optional().describe('Default: current chat. Another connected chat requires an owner DM turn.');
  const replyTo = z.string().min(1).max(256).optional().describe('Optional message guid to quote-reply to. Requires BlueBubbles Private API; ignored without it.');
  server.tool('send_text', 'Send an immediate iMessage through the active local BlueBubbles connection. Normal final answers are sent automatically.',
    { text: z.string().min(1).max(20000), chat_id: chat, reply_to_message_id: replyTo },
    ({ text, chat_id, reply_to_message_id }) => scoped(chat_id, (scope, target) => reply_to_message_id
      ? scope.im.sendText(target, text, { replyToMessageId: reply_to_message_id })
      : scope.im.sendText(target, text)));
  server.tool('set_reaction', 'Add or remove a tapback reaction on an iMessage in the connected conversation. Requires BlueBubbles Private API; without it nothing is sent and sent is false.',
    { message_id: z.string().min(1).max(256), reaction: z.enum(['love', 'like', 'dislike', 'laugh', 'emphasize', 'question']), remove: z.boolean().optional(), chat_id: chat },
    ({ message_id, reaction, remove, chat_id }) => scoped(chat_id, async (scope, target) => {
      if (!scope.im.react) throw new Error('IMESSAGE_REACTION_UNAVAILABLE');
      return { sent: await scope.im.react(target, message_id, reaction, remove === true) };
    }));
  server.tool('send_to_private_chat', 'Send the exact document from the companion main chat to the iMessage private chat explicitly selected by the owner. Use its existing task ID (list_sessions). A messageId confirms bridge acceptance. On an uncertain result the recipient can request the same document in that chat.',
    { target_session_id: z.string().min(1).max(256), text: z.string().min(1).max(20000) },
    async ({ target_session_id, text }) => {
      const context = deps.getSessionContext();
      if (!deps.sendDirectDelivery || readChannelToolScope(context)) return result({ error: 'OWNER_INPUT_REQUIRED' }, true);
      try {
        const receipt = await deps.sendDirectDelivery(context, target_session_id, text);
        return result({ target_session_id, messageId: receipt.messageId, status: 'accepted_by_bridge' });
      } catch (e) {
        const code = e instanceof Error ? e.message : '';
        return result({ error: ['OWNER_INPUT_REQUIRED', 'PRIVATE_CHAT_NOT_CONNECTED', 'BLUEBUBBLES_SEND_UNKNOWN'].includes(code)
          ? code : 'IMESSAGE_OPERATION_FAILED' }, true);
      }
    });
  server.tool('latest_direct_delivery', 'Read the latest document explicitly addressed to this private chat, including after a failed send. For a dated request set after to the earliest requested Unix timestamp in milliseconds. When the user asks for the original, return its text verbatim as your normal final reply.',
    { after: z.number().int().min(0).default(0) }, { readOnlyHint: true, destructiveHint: false },
    ({ after }) => scoped(undefined, async scope => {
      if (scope.chatKind !== 'direct' || !scope.readDirectDelivery) throw new Error();
      return { document: scope.readDirectDelivery(after) };
    }, 'DIRECT_DELIVERY_UNAVAILABLE'));
  server.tool('send_file', 'Send a local file through the active iMessage connection. BlueBubbles and iMessage determine the maximum size.',
    { path: z.string().min(1), name: z.string().max(255).optional(), chat_id: chat },
    ({ path: file, name, chat_id }) => scoped(chat_id, async (scope, target) => {
      if (!path.isAbsolute(file)) throw new Error('PATH_NOT_ABSOLUTE');
      const realFile = await fs.realpath(file);
      if (!scope.requesterIsOwner) {
        const workingDir = deps.getSessionContext().workingDir;
        if (!workingDir) throw new Error('WORKING_DIR_REQUIRED');
        const relative = path.relative(await fs.realpath(workingDir), realFile);
        if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('PERMISSION_DENIED');
      }
      scope.assertCurrent?.();
      return scope.im.sendFile(target, realFile, name);
    }));
  server.tool('fetch_attachment', 'Download the full original of an attachment in the current chat into the task working directory, including files over 64 MiB and originals the channel only gave as a preview. Use message_id and attachment_guid from the attachment note or history.',
    { message_id: z.string().min(1).max(512), attachment_guid: z.string().min(1).max(512) },
    { readOnlyHint: true, destructiveHint: false },
    ({ message_id, attachment_guid }) => scoped(undefined, async (scope, target) => {
      const workingDir = deps.getSessionContext().workingDir;
      if (!workingDir) throw new Error('WORKING_DIR_REQUIRED');
      const realWork = await fs.realpath(workingDir);
      const dir = path.join(realWork, 'imessage-attachments');
      await fs.mkdir(dir, { recursive: true });
      if (!(await fs.lstat(dir)).isDirectory() || path.relative(realWork, await fs.realpath(dir)) !== 'imessage-attachments')
        throw new Error('PERMISSION_DENIED');
      return scope.im.fetchAttachment(target, message_id, attachment_guid, dir);
    }, 'IMESSAGE_ATTACHMENT_UNAVAILABLE'));
  server.tool('history', 'Read one page of iMessage history from a connected conversation. Returns at most 100 messages; advance offset for the next page.',
    { chat_id: chat, after: z.number().int().min(0).default(0), before: z.number().int().min(0).optional(), offset: z.number().int().min(0).default(0) },
    { readOnlyHint: true, destructiveHint: false },
    ({ chat_id, after, before, offset }) => scoped(chat_id, (scope, target) => scope.im.readHistory(target, after, before ?? Date.now(), offset)));
  server.tool('archive_history', 'Search the current chat in its local bbcodex SQLite archive, including available cached attachments.',
    { query: z.string().max(1024).optional(), before: z.number().int().positive().optional(), limit: z.number().int().min(1).max(100).default(30) },
    { readOnlyHint: true, destructiveHint: false },
    ({ query, before, limit }) => scoped(undefined, async scope => {
      if (!scope.readArchive) throw new Error();
      const page = await scope.readArchive(query, before, limit);
      if (readChannelToolScope(deps.getSessionContext()) !== scope) throw new Error();
      return page;
    }, 'IMESSAGE_ARCHIVE_UNAVAILABLE'));
  server.tool('status', 'Read local iMessage connection health and connected chats. Uncertain deliveries require checking history before retrying.', {},
    { readOnlyHint: true, destructiveHint: false },
    () => scoped(undefined, async (scope, target) => ({
      health: scope.im.health(), chats: scope.im.listChats().filter(chat =>
        (scope.requesterIsOwner && scope.chatKind === 'direct') || chat.guid === target),
    })));
  return server;
}
