import { gzip as gzipCb } from 'node:zlib';
import { promisify } from 'node:util';
import { ipcMain } from 'electron';
import { GIT_REVIEW_REMOTE_OP_CHANNEL } from '@cindy/device-link';

import { createLogger } from '../logger.js';
import {
  panelReadDeps,
  parseBranchDiffPayload,
  parseCommitDiffPayload,
  parseCommitsPayload,
  parseFileDiffPayload,
  parseImagePreviewPayload,
  parseMarkdownPreviewPayload,
  parseReviewDataPayload,
  parseSessionId,
  readReviewBranchDiff,
  readReviewCommitDiff,
  readReviewCommits,
  readReviewData,
  readReviewFileDiff,
  readReviewImagePreview,
  readReviewMarkdownPreview,
  readReviewSummary,
} from './ipc.js';
import { withSessionReviewExecution } from './sshReviewBackend.js';
import {
  getTurnChangeSets,
  listTurnChangeSets,
  TURN_CHANGE_SET_DETAIL_ID_LIMIT,
} from '../turn-change-set/store.js';
import { throwIpcError } from '../utils/ipcValidate.js';

const log = createLogger('git-review/device-op');

const gzipAsync = promisify(gzipCb);

const GIT_REVIEW_MAX_JSON_BYTES = 1_800_000;

export interface GitReviewRemoteOpArgs {
  op: string;
  payload: unknown;
}

export type GitReviewRemoteOpResult =
  | { ok: true; result: unknown }
  | { ok: true; resultGz: string }
  | { ok: false; code: 'OVERSIZE' }
  | { ok: false; message: string };

function bad(message: string): GitReviewRemoteOpResult {
  return { ok: false, message };
}

async function encodeResult(result: unknown): Promise<GitReviewRemoteOpResult> {
  const json = JSON.stringify(result);
  if (Buffer.byteLength(json, 'utf8') <= GIT_REVIEW_MAX_JSON_BYTES) {
    return { ok: true, result };
  }
  const gzB64 = (await gzipAsync(Buffer.from(json, 'utf8'))).toString('base64');
  if (gzB64.length <= GIT_REVIEW_MAX_JSON_BYTES) {
    return { ok: true, resultGz: gzB64 };
  }
  return { ok: false, code: 'OVERSIZE' };
}

async function dispatchRemoteOp(op: string, payload: unknown): Promise<unknown> {
  switch (op) {
    case 'turn-list':
      return listTurnChangeSets(parseSessionId(payload));
    case 'turn-get': {
      const sessionId = parseSessionId(payload);
      const ids = (payload as { ids?: unknown }).ids;
      if (
        !Array.isArray(ids) ||
        ids.length > TURN_CHANGE_SET_DETAIL_ID_LIMIT ||
        ids.some((id) => typeof id !== 'string' || id.length === 0 || id.length > 256)
      ) {
        throwIpcError('INVALID_PARAMS', 'Invalid turn change-set ids');
      }
      return getTurnChangeSets(sessionId, ids as string[]);
    }
    case 'get': {
      const { sessionId, options } = parseReviewDataPayload(payload);
      return withSessionReviewExecution(sessionId, () => readReviewData(sessionId, options, panelReadDeps));
    }
    case 'summary': {
      const sessionId = parseSessionId(payload);
      return withSessionReviewExecution(sessionId, () => readReviewSummary(sessionId));
    }
    case 'commits': {
      const { sessionId, baseRef } = parseCommitsPayload(payload);
      return withSessionReviewExecution(sessionId, () => readReviewCommits(sessionId, baseRef));
    }
    case 'commit-diff': {
      const { sessionId, oid, options } = parseCommitDiffPayload(payload);
      return withSessionReviewExecution(sessionId, () => readReviewCommitDiff(sessionId, oid, options));
    }
    case 'branch-diff': {
      const { sessionId, baseRef, options } = parseBranchDiffPayload(payload);
      return withSessionReviewExecution(sessionId, () => readReviewBranchDiff(sessionId, baseRef, options));
    }
    case 'file-diff': {
      const { sessionId, request } = parseFileDiffPayload(payload);
      return withSessionReviewExecution(sessionId, () => readReviewFileDiff(sessionId, request));
    }
    case 'image-preview': {
      const { sessionId, request } = parseImagePreviewPayload(payload);
      return withSessionReviewExecution(sessionId, () => readReviewImagePreview(sessionId, request));
    }
    case 'markdown-preview': {
      const { sessionId, request } = parseMarkdownPreviewPayload(payload);
      return withSessionReviewExecution(sessionId, () => readReviewMarkdownPreview(sessionId, request));
    }
    default:
      return null;
  }
}

const READ_OPS = new Set([
  'turn-list',
  'turn-get',
  'get',
  'summary',
  'commits',
  'commit-diff',
  'branch-diff',
  'file-diff',
  'image-preview',
  'markdown-preview',
]);

async function handleRemoteOp(args: GitReviewRemoteOpArgs): Promise<GitReviewRemoteOpResult> {
  if (!args || typeof args.op !== 'string') {
    return bad('invalid remote-op args');
  }
  if (!READ_OPS.has(args.op)) {
    return bad(`unknown op: ${args.op}`);
  }
  try {
    const result = await dispatchRemoteOp(args.op, args.payload);
    return await encodeResult(result);
  } catch (err) {
    if (err instanceof Error && /\[(INVALID_PARAMS|PRECONDITION_FAILED)\]/.test(err.message)) throw err;
    const message = err instanceof Error ? err.message : String(err);
    if (/\[SSH_[A-Z_]+\]/.test(message)) {
      log.warn('git-review remote-op SSH backend unavailable', { op: args.op });
      return bad('SSH workspace review is unavailable on the controlled device');
    }
    log.warn('git-review remote-op failed', { op: args.op, message });
    return bad(message);
  }
}

export function registerGitReviewDeviceOp(): void {
  ipcMain.handle(GIT_REVIEW_REMOTE_OP_CHANNEL, async (_event, args: GitReviewRemoteOpArgs) => {
    return handleRemoteOp(args);
  });
  log.info('git-review device-op registered');
}

export const __gitReviewDeviceOpTesting = {
  handleRemoteOp,
  encodeResult,
  GIT_REVIEW_MAX_JSON_BYTES,
};
