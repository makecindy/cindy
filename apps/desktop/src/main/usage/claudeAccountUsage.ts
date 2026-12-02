import {
  refreshQuotaCredentialOwner,
  cloudQuotaOwnerKey,
  quotaCredentialGeneration,
  onQuotaCredentialSourceChanged,
} from '../model-access/quotaCredentialState.js';
import type { ClaudeQuotaClear } from '../../shared/claudeQuotaState.js';
import { readOrganizationAccountUsage } from './organizationAccountUsage.js';
import {
  USAGE_CLAUDE_ACCOUNT_CHANGED,
  createOrganizationQuotaReader,
  type ClaudeAccountUsageSnapshot,
} from './organizationAccountUsageCore.js';
/**
 * Cindy AI 企业账号配额读取与广播。公开函数和 IPC 沿用 Claude 历史命名。
 *
 * 唯一来源是 Model Access GET /api/model-access/quota，使用 Cindy 登录认证，
 * 不读取推理 Key，也不直连网关管理 API。旧服务端缺少接口时按不可用处理。
 * spend / maxBudget / currency / budgetResetAt 保持服务端周期额度口径；
 * todaySpend 为服务端统计口径的当天跨客户端消费，dailyLimitEnabled 控制日额度是否启用。
 *
 * 账号配额独立于 usageBroadcaster 的本机 turn 记账：任务收尾并列触发刷新，
 * 同账号并发合并、10 秒节流，首次成功后每 5 分钟空闲刷新。请求超时为 8 秒。
 * 失败不覆盖同账号已有快照、不广播；权威不限额和身份/来源失效会清缓存并广播。
 */

import { BrowserWindow } from 'electron';
import { isProviderDisabled } from '@cindy/model-providers';

import { getAuthState } from '../authManager';
import { tapWindowBroadcast } from '../device-link/broadcast-tap.js';
import { readModelDisableOverrides } from '../maker-host/model-disable-store.js';

export { USAGE_CLAUDE_ACCOUNT_CHANGED, type ClaudeAccountUsageSnapshot };

/**
 * 空闲轮询周期: 5 分钟。
 * 目的: 即使本机不跑 cc turn (其它客户端在消费), chip 上的 daily / monthly 也要能
 * 持续追到最新状态, 不能停在最后一次 turn 的快照。5 分钟是经验权衡: 比 10s 节流松,
 * 不会无谓请求 Model Access; 比小时级紧, 用户感知滞后控制在 ~5min。
 */
const IDLE_POLL_INTERVAL_MS = 5 * 60 * 1000;

let quotaSnapshotRevision = 0;
const quotaSnapshotListeners = new Set<() => void>();

function broadcast(payload: ClaudeAccountUsageSnapshot | null): void {
  quotaSnapshotRevision++;
  for (const listener of quotaSnapshotListeners) listener();

  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(USAGE_CLAUDE_ACCOUNT_CHANGED, payload);
    }
  }
  // device-link:控制端远程网关形态会话 chip 镜像被控端 daily/monthly 配额
  // (刷新自带 10s 节流 + turn-done 触发,低频;无 active 链路时 O(1) no-op)。
  tapWindowBroadcast(USAGE_CLAUDE_ACCOUNT_CHANGED, payload);
}

/** 仅已登录的组织账号读取企业额度；个人账号和未登录模式不请求。 */
function currentQuotaOwner(): { ownerKey: string } | null {
  if (isProviderDisabled(readModelDisableOverrides(), 'xd')) return null;
  const auth = getAuthState();
  if (auth.mode !== 'cloud' || auth.user?.membershipKind !== 'org' || !auth.dataOwnerId) return null;
  return { ownerKey: cloudQuotaOwnerKey(auth)! };
}

const reader = createOrganizationQuotaReader({
  currentOwner: currentQuotaOwner,
  readQuota: () => readOrganizationAccountUsage(),
  broadcast,
  readCredentialGeneration: quotaCredentialGeneration,
  beforeFetch: refreshQuotaCredentialOwner,
  idlePollIntervalMs: IDLE_POLL_INTERVAL_MS,
  queueOnOwnerMismatch: true,
});

/** Reset process-local quota state for tests that share one module instance. */
export function __resetClaudeAccountUsageForTesting(): void {
  reader.reset();
  quotaSnapshotRevision = 0;
  quotaSnapshotListeners.clear();
}

/**
 * 触发一次 Claude 账号配额刷新 (background)。
 *   - in-flight 去重: 已有同账号读取时等待共享结果
 *   - 节流: 距上次拉取 < 10s 跳过 (force=true 跳过节流, warm-start 用)
 *   - 拉到新数据后写 in-memory snapshot + broadcast
 *   - 首次成功 fetch 后启动空闲轮询定时器 (5 分钟周期)
 */
export function triggerClaudeAccountUsageRefresh(force = false): Promise<void> {
  return reader.triggerRefresh(force);
}

export function readClaudeAccountUsageSnapshot(): ClaudeAccountUsageSnapshot | null {
  return reader.readSnapshot();
}

/** Authoritative no-limit state is replayable even if no renderer heard its push. */
export function readClaudeAccountQuotaClear(): ClaudeQuotaClear | null {
  return reader.readQuotaClear();
}

export function readClaudeAccountUsageRevision(): number {
  return quotaSnapshotRevision;
}

export function observeClaudeAccountUsage(listener: () => void): () => void {
  quotaSnapshotListeners.add(listener);
  return () => { quotaSnapshotListeners.delete(listener); };
}

// A new gateway invalidates both finite and unlimited results from the previous
// source. Replayable invalidation also covers renderers that missed the push.
onQuotaCredentialSourceChanged((ownerKey) => {
  reader.invalidate({ expectedOwnerKey: ownerKey, refreshAfter: true });
});
