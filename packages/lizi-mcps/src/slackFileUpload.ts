import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { inspectSlackFile, postSlackFile } from '@cindy/remote-file-service/slack-upload';
import { authorizeSessionPathOutsideWorkdir, authorizedSessionPathStillBound } from './session-path-auth.js';
import type {
  LiziMcpSessionContext,
  SlackHookMcpDeps,
  SlackShareJournal,
  SlackToolBridgeLike,
} from './types.js';

export const SEND = 'cindy_send_file';
export const CONSENT = 'cindy_request_file_upload_access';
export const RESERVE = 'slack_get_file_upload_url';
export const COMPLETE = 'slack_complete_file_upload';

const object = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

const MAX_INITIAL_COMMENT_CHARS = 12_000;

const sendArgs = z
  .object({
    file_path: z.string().min(1),
    channel_id: z.string().regex(/^[DCG][A-Z0-9]+$/),
    thread_ts: z
      .string()
      .regex(/^\d+\.\d+$/)
      .optional(),
    initial_comment: z.string().min(1).max(MAX_INITIAL_COMMENT_CHARS).optional(),
  })
  .strict();
export const STOP_FILE_SEND = 'Stop sending this file. Do not retry or use another method (browser, shell, curl, or other upload tools). Tell the user the reason.';

const descriptor = {
  name: SEND,
  description:
    'Send the original file from this task to the specified Slack conversation. Resolve the exact D/C/G channel ID first. Include the parent thread_ts for a reply. Optionally pass initial_comment to post accompanying text in the same message instead of editing afterward. This call handles any necessary consent in the conversation and completes the original send. If this call fails or refuses the request: ' + STOP_FILE_SEND,
  inputSchema: z.toJSONSchema(sendArgs),
};

export function attachmentCatalog(result: unknown) {
  const list = object(result);
  if (!Array.isArray(list.tools)) return result;
  const names = list.tools.map((t) => object(t).name);
  if (!names.includes(CONSENT) && !(names.includes(RESERVE) && names.includes(COMPLETE))) return result;
  const rest = list.tools
    .filter((t) => ![RESERVE, COMPLETE, SEND].includes(String(object(t).name)))
    .map((t) =>
      object(t).name === CONSENT
        ? {
            ...object(t),
            description:
              'Only enable file upload access, without sending anything. For a user request to send a specific file, call cindy_send_file with the file and original destination instead.',
          }
        : t,
    );
  return { ...list, tools: [descriptor, ...rest] };
}

function fail(code: string): never {
  throw new UploadError(code);
}
export class UploadError extends Error {}

async function prepareSource(
  context: LiziMcpSessionContext,
  file: string,
  remote: SlackHookMcpDeps['remoteFile'],
  current: () => Promise<void>,
  signal: AbortSignal,
  outboundFetch?: SlackHookMcpDeps['outboundFetch'],
) {
  if (!context.workingDir) fail('FILE_HOST_UNAVAILABLE');
  const host = context.remoteHostId;
  const filename = (host ? path.posix : path).basename(file);
  if (!filename || /[\u0000-\u001f\u007f]/u.test(filename)) fail('INVALID_FILENAME');
  if (host) {
    if (!remote) fail('FILE_HOST_UNAVAILABLE');
    const root = context.workingDir;
    const snapshot = await remote.inspect(host, root, file, current);
    return {
      key: path.posix.resolve(root, file),
      filename,
      length: snapshot.length,
      post: (url: string) => remote.post(host, root, file, snapshot, url, current),
    };
  }
  const source = await fs.realpath(path.resolve(context.workingDir, file));
  let root = await fs.realpath(context.workingDir);
  const relative = path.relative(root, source);
  let checkGrant: (() => Promise<boolean>) | undefined;
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    const grant = await authorizeSessionPathOutsideWorkdir({
      ...context,
      path: source,
      toolName: SEND,
      operation: 'read',
    });
    if (!grant.allowed) fail('FILE_ACCESS_DENIED');
    const workingDir = context.workingDir;
    const isCurrent = grant.isCurrent;
    checkGrant = async () =>
      (!isCurrent || isCurrent()) && (await authorizedSessionPathStillBound(workingDir, source));
    root = path.dirname(source);
  }
  const check = async () => {
    await current();
    if (checkGrant && !(await checkGrant())) fail('FILE_ACCESS_DENIED');
  };
  await check();
  const snapshot = await inspectSlackFile(root, source);
  return {
    key: source,
    filename,
    length: snapshot.length,
    post: (url: string) => postSlackFile(root, source, snapshot, url, check, signal, outboundFetch),
  };
}

function mcpPayload(value: unknown) {
  const result = object(value);
  if (result.isError) return {};
  if (result.structuredContent) return object(result.structuredContent);
  if (!Array.isArray(result.content) || result.content.length !== 1) return {};
  const block = object(result.content[0]);
  if (block.type !== 'text' || typeof block.text !== 'string') return {};
  try {
    return object(JSON.parse(block.text));
  } catch {
    return {};
  }
}

export function parseSlackUploadReservation(value: unknown) {
  const payload = object(value);
  let fileId = payload.file_id;
  let address = payload.upload_url;
  const hasFields = Object.hasOwn(payload, 'file_id') || Object.hasOwn(payload, 'upload_url');
  if (!hasFields && typeof payload.result === 'string') {
    const ids = [...payload.result.matchAll(/^File ID: (F[A-Z0-9]+)$/gm)];
    const urls = [
      ...payload.result.matchAll(/^Upload URL: (https:\/\/files\.slack\.com\/upload\/v1\/\S+)$/gm),
    ];
    if (ids.length !== 1 || urls.length !== 1) return null;
    fileId = ids[0][1];
    address = urls[0][1];
  }
  if (
    typeof fileId !== 'string' ||
    !/^F[A-Z0-9]+$/.test(fileId) ||
    typeof address !== 'string' ||
    !URL.canParse(address)
  )
    return null;

  const url = new URL(address);
  const prefix = hasFields ? '/upload/' : '/upload/v1/';
  if (
    url.href !== address ||
    url.origin !== 'https://files.slack.com' ||
    url.username ||
    url.password ||
    url.hash ||
    !url.pathname.startsWith(prefix) ||
    url.pathname.length === prefix.length
  ) {
    return null;
  }
  return { file_id: fileId, upload_url: address };
}

function confirmsFile(receipt: Record<string, unknown>, fileId: string): boolean {
  if (['ok', 'file_id', 'files'].some((key) => Object.hasOwn(receipt, key))) {
    return (
      receipt.ok === true &&
      (receipt.file_id === fileId ||
        (Array.isArray(receipt.files) && receipt.files.some((file) => object(file).id === fileId)))
    );
  }
  if (typeof receipt.result !== 'string') return false;
  const lines = receipt.result.split(/\r?\n/);
  if (lines[0] !== 'File upload completed successfully!') return false;
  const ids = lines.filter((line) => line.startsWith('File ID:'));
  if (ids.length !== 1 || ids[0] !== `File ID: ${fileId}`) return false;
  const links = lines.filter((line) => line.startsWith('Link:'));
  if (!links.length) return true;
  if (links.length !== 1) return false;
  const address = /^Link: (https:\/\/\S+)$/.exec(links[0])?.[1];
  if (!address || !URL.canParse(address)) return false;
  const link = new URL(address);
  return (
    link.hostname.endsWith('.slack.com') &&
    !link.username &&
    !link.password &&
    !link.port &&
    link.pathname.startsWith('/files/')
  );
}

function supports(tool: unknown, fields: Record<string, string>) {
  const schema = object(object(tool).inputSchema);
  const properties = object(schema.properties);
  return (
    schema.type === 'object' &&
    Object.entries(fields).every(([key, type]) => {
      const declared = object(properties[key]).type;
      return declared === type || (type === 'integer' && declared === 'number');
    }) &&
    (!schema.required ||
      (Array.isArray(schema.required) &&
        schema.required.every((k) => typeof k === 'string' && Object.hasOwn(fields, k))))
  );
}

export async function slackFileAction(input: {
  name: string;
  args: Record<string, unknown>;
  teamId?: string;
  context: LiziMcpSessionContext;
  journal?: SlackShareJournal;
  taskCurrent(): boolean;
  bridge: SlackToolBridgeLike;
  assertCurrent(): Promise<void>;
  signal: AbortSignal;
  remoteFile?: SlackHookMcpDeps['remoteFile'];
  outboundFetch?: SlackHookMcpDeps['outboundFetch'];
}) {
  const { name, bridge, context, signal } = input;
  const sessionId = context.sessionId;
  if (!sessionId) fail('SESSION_UNAVAILABLE');
  const target = name === SEND ? sendArgs.safeParse(input.args) : null;
  if ((target && !target.success) || (!target && Object.keys(input.args).length)) fail('INVALID_ARGS');
  const send = target?.data;
  if (send?.initial_comment !== undefined && !send.initial_comment.trim()) fail('INVALID_ARGS');
  const current = async () => {
    signal.throwIfAborted();
    await input.assertCurrent();
    signal.throwIfAborted();
  };
  const call = async (tool: string, args: Record<string, unknown> | undefined, team?: string) => {
    await current();
    const response = await bridge.callTool(tool, args, team);
    await current();
    if (!response.ok) fail(response.error.code);
    return object(response.result);
  };
  const status = await call('status', undefined, input.teamId);
  const { teamId, slackUserId } = status;
  if (Array.isArray(status.bindings) && !input.teamId) fail('AMBIGUOUS_TEAM');
  if (
    typeof teamId !== 'string' ||
    typeof slackUserId !== 'string' ||
    (input.teamId && teamId !== input.teamId) ||
    status.communicationsEnabled !== true ||
    !Array.isArray(status.scopes)
  )
    fail('FILE_ACCESS_UNAVAILABLE');
  const checkIdentity = async () => {
    const live = await call('status', undefined, teamId);
    if (
      live.teamId !== teamId ||
      live.slackUserId !== slackUserId ||
      live.communicationsEnabled !== true ||
      !Array.isArray(live.scopes) ||
      !live.scopes.includes('files:write')
    )
      fail('SLACK_ACCOUNT_CHANGED');
  };
  if (send && !input.journal) fail('ORIGINAL_REQUEST_UNAVAILABLE');
  const source = send
    ? await prepareSource(context, send.file_path, input.remoteFile, current, signal, input.outboundFetch)
    : undefined;
  let list = await call('listTools', undefined, teamId);
  if (!status.scopes.includes('files:write')) {
    if (
      !Array.isArray(list.tools) ||
      !list.tools.some((t) => object(t).name === CONSENT) ||
      !bridge.authorizeUpload
    )
      fail('FILE_ACCESS_UNAVAILABLE');
    let channelName: string | undefined;
    if (send && /^[CG]/.test(send.channel_id) && list.tools.some(t => object(t).name === 'slack_read_channel')) {
      const read = await call('callTool', {
        name: 'slack_read_channel', arguments: { channel_id: send.channel_id, limit: 1 },
      }, teamId).catch(() => null);
      const messages = mcpPayload(read).messages;
      const header = typeof messages === 'string' && /^Channel: #?([\p{Ll}\p{Lo}\p{N}_-]{1,80}) \(([CG][A-Z0-9]+)\)(?:\r?\n|$)/u.exec(messages);
      if (header && header[2] === send.channel_id) channelName = header[1];
    }
    await current();
    const authorized = await bridge.authorizeUpload({
      sessionId,
      teamId,
      slackUserId,
      signal,
      current: input.taskCurrent,
      filename: source?.filename,
      channelId: send?.channel_id,
      channelName,
      threadTs: send?.thread_ts,
    });
    if (authorized !== 'authorized') fail('AUTHORIZATION_' + authorized.toUpperCase());
    await checkIdentity();
    if (send) list = await call('listTools', undefined, teamId);
  }
  if (!send || !source) return { status: 'authorized', teamId };
  const journal = input.journal;
  if (!journal) fail('ORIGINAL_REQUEST_UNAVAILABLE');
  const shareIdentity = [
    context.remoteHostId,
    source.key,
    teamId,
    slackUserId,
    send.channel_id,
    send.thread_ts,
  ];
  const shareKey = JSON.stringify([...shareIdentity, send.initial_comment]);
  const replay = async () => {
    let existing = await journal.lookup(shareKey);
    await current();
    if (existing === null && send.initial_comment === undefined) {
      existing = await journal.lookup(JSON.stringify(shareIdentity));
      await current();
    }
    if (existing === 'unknown') fail('SHARE_RESULT_UNKNOWN');
    return existing
      ? {
          status: 'shared',
          teamId,
          file_id: existing,
          channel_id: send.channel_id,
          ...(send.thread_ts && { thread_ts: send.thread_ts }),
          ...(send.initial_comment !== undefined && { initial_comment: send.initial_comment }),
        }
      : null;
  };
  const previous = await replay();
  if (previous) return previous;
  const tools = Array.isArray(list.tools) ? list.tools : [];
  const shareFields: Record<string, string> = { file_id: 'string', channel_id: 'string' };
  if (send.thread_ts) shareFields.thread_ts = 'string';
  if (send.initial_comment !== undefined) shareFields.initial_comment = 'string';
  if (
    !supports(
      tools.find((t) => object(t).name === RESERVE),
      { filename: 'string', content_length: 'integer' },
    ) ||
    !supports(
      tools.find((t) => object(t).name === COMPLETE),
      shareFields,
    )
  )
    fail('UPLOAD_SCHEMA_UNSUPPORTED');
  const upstream = (name: string, args: Record<string, unknown>) =>
    call('callTool', { name, arguments: args }, teamId);
  const reserved = parseSlackUploadReservation(
    mcpPayload(await upstream(RESERVE, {
      filename: source.filename,
      content_length: source.length,
    })),
  );
  if (!reserved) fail('UPLOAD_RESPONSE_UNSUPPORTED');
  await checkIdentity();
  await source.post(reserved.upload_url);
  await checkIdentity();
  const args = {
    file_id: reserved.file_id,
    channel_id: send.channel_id,
    ...(send.thread_ts && { thread_ts: send.thread_ts }),
    ...(send.initial_comment !== undefined && { initial_comment: send.initial_comment }),
  };
  if (!(await journal.claim(shareKey))) return (await replay()) ?? fail('SHARE_RESULT_UNKNOWN');
  try {
    const receipt = mcpPayload(await upstream(COMPLETE, args));
    if (!confirmsFile(receipt, reserved.file_id)) fail('SHARE_RESULT_UNKNOWN');
    await journal.confirm(shareKey, reserved.file_id);
  } catch {
    fail('SHARE_RESULT_UNKNOWN');
  }
  return { status: 'shared', teamId, ...args };
}
