import { getActiveAppSession } from '../../../desktop/src/main/appSessionState.js';
import { codexAccountDisplayKey } from '../../../desktop/src/main/maker-host/codex-auth-identity.js';
import { legacyCodexAccountHome } from '../../../desktop/src/main/maker-host/codex-account-path.js';
import { readCodexLocalAuthPreview } from '../../../desktop/src/main/maker-host/codex-local-auth-state.js';
import type { CodexRateLimitAccountIdentity } from '../../../desktop/src/main/usage/codexRateLimitReset.js';
import {
  clearCodexAccountUsageSnapshot,
  forgetCodexAccountUsageSnapshots,
  readAttributedCodexAccountUsage,
  recordCodexAccountUsageSnapshot,
  type CodexAccountUsagePayload,
} from '../../../desktop/src/main/usageBroadcasterCore.js';
import { getUserDataDir, userDataPath } from '../../../desktop/src/main/userDataPath.js';

export const HOST_CODEX_ACCOUNT_USAGE_NOTES = {
  order: '退出或更换 Codex 登录时，先停进程再清这个登录的额度；停进程期间 Cindy 账号变了就不清。先后和代次判断与桌面 setCodexAccountRetirement 一致。',
  ticket: '一次读取从开始时记下账号、登录变化次数和占用代次，写之前复核；读取途中换过登录、换过账号或被桌面占用过，结果就不落盘。',
  label: 'Host 写入时带上账号标识（和 readCodexLocalAuthPreview 的 accountKey 同一个算法）。标识不同或没有标识的旧记录整份替换，不合并。',
  check: '读默认登录和额外连接的记录时，带标识的要和当前登录一致才用。核对复用供应商列表已在用的登录预览，只取标识，不取令牌；返回和推送都不带标识。没有标识的记录多半是桌面写的，照旧显示。',
  hold: '桌面占用期间不写也不清，每次读都丢掉内存里的旧值重新看文件；归还后第一次读写也一样，占用前的内存不会再写回去。',
  owed: '每次登录变化先记账，清完才销账。欠账期间不给出这个登录的额度；桌面占用时不清，归还后补。记账按 Cindy 账号分开，清到一半换了 Cindy 账号，账留到换回来再清。',
} as const;

interface HostCodexUsageHolds {
  isProfileHeld(): boolean;
  holdGeneration(): number;
}

const DEFAULT_LOGIN = 'openai';

let holds: HostCodexUsageHolds = { isProfileHeld: () => false, holdGeneration: () => 0 };
let seenHold = 0;
let wasHeld = false;
const loginChanges = new Map<string, number>();
const owed = new Map<string, Set<string>>();

const ownerId = () => getActiveAppSession().dataOwnerId ?? '';

function sameOwner(): () => boolean {
  const { generation } = getActiveAppSession();
  return () => getActiveAppSession().generation === generation;
}

function sameHold(): () => boolean {
  const at = holds.holdGeneration();
  const held = holds.isProfileHeld();
  return () => !held && !holds.isProfileHeld() && holds.holdGeneration() === at;
}

export function bindHostCodexUsageHolds(next: HostCodexUsageHolds): void {
  holds = next;
}

function dropStaleMemory(): boolean {
  const held = holds.isProfileHeld();
  const at = holds.holdGeneration();
  if (held || wasHeld || at !== seenHold) forgetCodexAccountUsageSnapshots();
  wasHeld = held;
  seenHold = at;
  return held;
}

async function clear(providerId: string, owner: () => boolean): Promise<void> {
  const id = ownerId();
  const debts = owed.get(id) ?? new Set<string>();
  owed.set(id, debts.add(providerId));
  if (dropStaleMemory()) return;
  const hold = sameHold();
  await clearCodexAccountUsageSnapshot(providerId, hold);
  if (owner() && hold()) debts.delete(providerId);
}

export async function settleHostCodexAccountUsage(): Promise<void> {
  if (dropStaleMemory()) return;
  const owner = sameOwner();
  await Promise.all([...owed.get(ownerId()) ?? []].map(providerId => clear(providerId, owner)));
}

export async function retireHostCodexAccountUsage(providerId: string, dispose: () => Promise<unknown>): Promise<void> {
  const owner = sameOwner();
  await dispose();
  if (!owner()) return;
  loginChanges.set(providerId, (loginChanges.get(providerId) ?? 0) + 1);
  await clear(providerId, owner);
}

export function captureHostCodexUsageLogin(providerId: string = DEFAULT_LOGIN): () => boolean {
  const owner = sameOwner();
  const hold = sameHold();
  const changes = loginChanges.get(providerId);
  return () => owner() && hold() && loginChanges.get(providerId) === changes;
}

export async function recordHostCodexAccountUsage(
  snapshot: unknown,
  { email, accountId }: CodexRateLimitAccountIdentity,
  providerId: string | undefined,
  isCurrent: () => boolean,
): Promise<void> {
  await settleHostCodexAccountUsage();
  if (!isCurrent()) return;
  const fingerprint = email && accountId ? codexAccountDisplayKey(email, accountId) : undefined;
  await recordCodexAccountUsageSnapshot(snapshot, providerId, { ...(fingerprint ? { fingerprint } : {}), isCurrent });
}

async function belongsToCurrentLogin(fingerprint: string, providerId: string): Promise<boolean> {
  const owner = ownerId();
  if (!owner || !/^[a-z0-9_-]{1,40}$/.test(providerId)) return false;
  const home = providerId === DEFAULT_LOGIN ? userDataPath('codex-home') : legacyCodexAccountHome(getUserDataDir(), owner, providerId);
  return fingerprint === (await readCodexLocalAuthPreview(home)).accountKey;
}

export async function readHostCodexAccountUsage(providerId: string = DEFAULT_LOGIN, view: 'quota' | 'public' = 'public'): Promise<CodexAccountUsagePayload | null> {
  await settleHostCodexAccountUsage();
  if (owed.get(ownerId())?.has(providerId)) return null;
  const found = await readAttributedCodexAccountUsage(providerId, view);
  if (!found) return null;
  if (found.fingerprint !== null && !await belongsToCurrentLogin(found.fingerprint, providerId)) return null;
  return found.snapshot;
}

export async function currentCodexUsageRecord(record: Record<string, unknown> | null, providerId: string = DEFAULT_LOGIN): Promise<Record<string, unknown> | null> {
  if (!record || owed.get(ownerId())?.has(providerId)) return null;
  const { accountFingerprint } = record;
  return typeof accountFingerprint !== 'string' || await belongsToCurrentLogin(accountFingerprint, providerId) ? record : null;
}
