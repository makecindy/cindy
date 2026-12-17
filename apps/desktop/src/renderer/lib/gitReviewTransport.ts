import { isSharedTaskPeer } from '@cindy/device-link';

import { gunzipBase64ToText } from './gzipBase64';

export function turnChangeReadApiFor(
  deviceId: string | null | undefined,
): Pick<typeof window.electronAPI.maker, 'listTurnChangeSets' | 'getTurnChangeSets'> {
  if (!deviceId) return window.electronAPI.maker;
  if (isSharedTaskPeer(deviceId)) {
    return {
      listTurnChangeSets: async () => [],
      getTurnChangeSets: async () => [],
    };
  }
  return {
    listTurnChangeSets: (sessionId) => invokeOp(deviceId, 'turn-list', { sessionId }),
    getTurnChangeSets: (sessionId, ids) => invokeOp(deviceId, 'turn-get', { sessionId, ids }),
  };
}

type LocalGitReview = typeof window.electronAPI.gitReview;

export type GitReviewReadApi = Pick<
  LocalGitReview,
  | 'get'
  | 'summary'
  | 'commits'
  | 'commitDiff'
  | 'branchDiff'
  | 'fileDiff'
  | 'imagePreview'
  | 'markdownPreview'
>;

const REMOTE_OP_CHANNEL = 'git-review:remote-op';

const OVERSIZE_MARKER = 'GIT_REVIEW_REMOTE_OVERSIZE';

export function isReviewRemoteOversizeError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes(OVERSIZE_MARKER);
}

type RemoteOpResult =
  | { ok: true; result: unknown }
  | { ok: true; resultGz: string }
  | { ok: false; code: 'OVERSIZE' }
  | { ok: false; message: string };

async function invokeOp<T>(deviceId: string, op: string, payload: object): Promise<T> {
  const res = (await window.electronAPI.deviceLink.invoke(deviceId, REMOTE_OP_CHANNEL, [
    { op, payload },
  ])) as RemoteOpResult | null | undefined;
  if (res && res.ok === true) {
    if ('resultGz' in res && typeof res.resultGz === 'string') {
      return JSON.parse(await gunzipBase64ToText(res.resultGz)) as T;
    }
    return (res as { ok: true; result: unknown }).result as T;
  }
  if (res && res.ok === false && 'code' in res && res.code === 'OVERSIZE') {
    throw new Error(`${OVERSIZE_MARKER}: review payload exceeds device-link frame budget`);
  }
  const message =
    res && res.ok === false && 'message' in res ? res.message : 'git-review remote-op failed';
  throw new Error(message);
}

export function gitReviewApiFor(deviceId: string | null | undefined): GitReviewReadApi {
  if (!deviceId) return window.electronAPI.gitReview;
  return {
    get: (p) => invokeOp(deviceId, 'get', p),
    summary: (p) => invokeOp(deviceId, 'summary', p),
    commits: (p) => invokeOp(deviceId, 'commits', p),
    commitDiff: (p) => invokeOp(deviceId, 'commit-diff', p),
    branchDiff: (p) => invokeOp(deviceId, 'branch-diff', p),
    fileDiff: (p) => invokeOp(deviceId, 'file-diff', p),
    imagePreview: (p) => invokeOp(deviceId, 'image-preview', p),
    markdownPreview: (p) => invokeOp(deviceId, 'markdown-preview', p),
  };
}
