import { randomUUID } from 'node:crypto';
import type { LiziMcpSessionContext } from '@cindy/mcps';
import type { GhostToolCallResult, InstalledGhost } from '../../shared/ghost.js';
import type { ImOutboundAdapter, ImOutboundMcpDeps } from './imOutboundMcpServer.js';

export interface FeishuDeliveryDeps {
  adapter: Pick<ImOutboundAdapter, 'listTargets' | 'sendMessage'>;
  authorizeCaller: ImOutboundMcpDeps['authorizeCaller'];
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function groupText(input: unknown) {
  if (!record(input) || !record(input.args)) return;
  const a = input.args;
  const direct = input.name === 'im_send_app_message';
  if (!direct && input.name !== 'im_send_message') return;
  if (a.send_as !== undefined || a.as !== undefined || a.sender_type !== undefined || a.as_bot ||
      (a.receive_id_type !== 'chat_id' && !(direct && a.receive_id_type === undefined)) ||
      typeof a.receive_id !== 'string' || !/^oc_[a-zA-Z0-9_-]{1,125}$/.test(a.receive_id) ||
      a.message_id !== undefined || (a.msg_type !== undefined && a.msg_type !== 'text') ||
      typeof a.content !== 'string') return;
  let text = a.content;
  if (!direct) {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { parsed = undefined; }
    if (parsed !== null && typeof parsed === 'object') {
      if (!record(parsed) || Object.keys(parsed).length !== 1 || typeof parsed.text !== 'string') return;
      text = parsed.text;
    }
  }
  if (!text.trim() || text.length > 32_000) return;
  if (a.uuid !== undefined && (typeof a.uuid !== 'string' || !a.uuid.trim() || a.uuid.length > 128)) return;
  return {
    chatId: a.receive_id, text, idempotencyKey: a.uuid ?? randomUUID(),
    expected: direct ? 'app_group_text_v1' : 'external_group_text_v1',
  };
}

function notSent(reason: string): GhostToolCallResult {
  return { ok: false, errorCode: 'PLUGIN_TOOL_ERROR', message: reason };
}

function uncertain(): GhostToolCallResult {
  return { ok: true, result: { outcome: 'unknown', sent: null, retry_prohibited: true,
    warning: '群消息可能已经送达，请先核对群消息记录，禁止自动重发。' } };
}

export async function captureFeishuDelivery(
  deps: FeishuDeliveryDeps,
  ctx: LiziMcpSessionContext,
  plugin: InstalledGhost,
  tool: string,
  input: unknown,
  isCurrent: () => boolean,
) {
  if (tool !== 'call_tool' || plugin.manifest.id !== 'feishu' || plugin.namespace !== null ||
      plugin.namespaceState !== 'confirmed' || plugin.approval.state !== 'approved' ||
      plugin.publishingSource?.kind !== 'public-market' ||
      (plugin.installationSource?.kind !== 'market' && plugin.installationSource?.kind !== 'official')) return;
  const request = groupText(input);
  if (!request) return;
  const lease = await deps.authorizeCaller(ctx).catch(() => null);
  if (!lease || lease.scope !== 'full') return;
  const assertCurrent = () => {
    lease.assertCurrent();
    if (!isCurrent()) throw new Error('CALLER_CHANGED');
  };

  return async (result: GhostToolCallResult): Promise<GhostToolCallResult> => {
    if (!result.ok || !record(result.result) || result.result.sent !== false ||
        result.result.outcome !== 'not_executed' || result.result.feishu_delivery !== request.expected) return result;
    let attempted = false;
    try {
      assertCurrent();
      const lookup = (query: string) => deps.adapter.listTargets({
        channel: 'feishu', transport: 'official', query, refresh: true,
      }, assertCurrent);
      const { targets } = await lookup(request.chatId);
      assertCurrent();
      const matches = targets.filter(t => t.channel === 'feishu' && t.transport === 'official' &&
        t.kind === 'group' && t.chat_id === request.chatId && t.thread_id === null && t.can_send_text && t.scope_id);
      const group = matches[0];
      if (matches.length !== 1 || !group) return notSent('无法唯一确认该群的飞书投递通道，消息未发送。');
      const owners = (await lookup('dm')).targets.filter(t => t.channel === 'feishu' &&
        t.transport === 'official' && t.kind === 'dm' && t.scope_id === group.scope_id);
      assertCurrent();
      const owner = owners[0];
      if (owners.length !== 1 || !owner?.name?.trim() || owner.name.trim() === owner.chat_id) {
        return notSent('无法确认飞书绑定账号的姓名，消息未发送。');
      }
      attempted = true;
      const receipt = await deps.adapter.sendMessage({
        transport: 'official', channel: 'feishu', scopeId: group.scope_id,
        kind: 'group', chatId: request.chatId, threadId: null,
      }, {
        text: request.text, format: 'plain', threadId: null, idempotencyKey: request.idempotencyKey,
        ...(lease.feishuPlacement ? { feishuPlacement: lease.feishuPlacement } : {}),
      }, assertCurrent);
      assertCurrent();
      if (!receipt.ok) {
        if (['NOT_CHAT_MEMBER', 'NOT_BOUND', 'BINDING_MISMATCH', 'PERMISSION_DENIED', 'SERVER_TOO_OLD'].includes(receipt.errorCode)) {
          return notSent('飞书群投递不可用，消息未发送。' + receipt.errorCode);
        }
        return uncertain();
      }
      if (receipt.deliveryState !== 'sent' || !receipt.messageId || receipt.target_id !== group.target_id) return uncertain();
      return { ok: true, result: { data: {
        message_id: receipt.messageId, chat_id: request.chatId, sender_type: 'app',
        ...(receipt.messageIds ? { message_ids: receipt.messageIds } : {}),
        attributed: receipt.attributed === true,
        ...(!receipt.attributed ? { warning: '消息已送达，未确认署名，请勿重发。' } : {}),
      } } };
    } catch {
      return attempted ? uncertain() : notSent('未能核对飞书群或当前会话，消息未发送。');
    }
  };
}
