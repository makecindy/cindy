import { useCallback, useEffect, useState } from 'react';

const STORAGE_KEY = 'usageChip.collapsed';
// 同值写入不会触发 storage 事件；revision 是支持存储事件的备用公告信号。
// 配额满时 revision 可能无法写入，下面的 BroadcastChannel 不依赖存储分配。
// revision 携带可比较的操作序（迟到/回放的旧信号不得覆盖更新的本地选择，
// #14774 Codex follow-up），格式 `${t}-${w}-${c}`：t 为毫秒时间戳，w 为窗口
// 随机 id（同毫秒并列时给出全序），c 为窗口内单调计数。
const STORAGE_REV_KEY = 'usageChip.collapsed.rev';
const CHANGE_EVENT = 'usage-chip-collapsed-changed';

interface PreferenceRevision {
  t: number;
  w: string;
  c: number;
}

const WINDOW_ID = Math.random().toString(36).slice(2);
let memoryPreference: boolean | null = null;
let canPersistPreference = true;
let revCounter = 0;
// latestChoice 是否已落盘于共享 REV 键：本地写入成功或采纳自共享存储的
// revision 视为持久；经通道采纳的 revision 由共享 REV 键推导（发起者可能
// 配额失败），未落盘时快照握手要把它转发给晚开窗口。
let revDurable = true;
// 本窗口已做出或已采纳的最新选择的序；晚于它的外部信号才被采纳。
let latestChoice: PreferenceRevision | null = null;

function encodeRevision(revision: PreferenceRevision): string {
  return `${revision.t}-${revision.w}-${revision.c}`;
}

function parseRevision(raw: unknown): PreferenceRevision | null {
  if (typeof raw === 'string') {
    const match = /^(\d+)-([0-9a-z]+)-(\d+)$/.exec(raw);
    return match ? { t: Number(match[1]), w: match[2], c: Number(match[3]) } : null;
  }
  if (
    typeof raw === 'object'
    && raw !== null
    && typeof (raw as PreferenceRevision).t === 'number'
    && typeof (raw as PreferenceRevision).w === 'string'
    && typeof (raw as PreferenceRevision).c === 'number'
  ) {
    return raw as PreferenceRevision;
  }
  return null;
}

function compareRevisions(a: PreferenceRevision, b: PreferenceRevision): number {
  return a.t - b.t
    || (a.w < b.w ? -1 : a.w > b.w ? 1 : 0)
    || a.c - b.c;
}

/**
 * 本窗口的新选择必须严格晚于已知的一切（含已采纳的远端选择）：同毫秒并列时
 * 跨窗口用时钟 +1 消除窗口 id 排序的偶然性；同窗口时钟回拨时复用上一个
 * 时间戳、靠递增计数保持单调（否则其他已记录旧 revision 的窗口会拒绝其后
 * 的全部信号，分叉无法愈合）（#14774 Codex follow-up）。
 */
function nextLocalRevision(): PreferenceRevision {
  revCounter += 1;
  const now = Date.now();
  const behind = latestChoice !== null && latestChoice.t >= now;
  const bump = behind && latestChoice!.w !== WINDOW_ID;
  return { t: behind ? latestChoice!.t + (bump ? 1 : 0) : now, w: WINDOW_ID, c: revCounter };
}

/** 迟到信号判定：无版本的信号只在本地没有任何选择记录时才可采纳。 */
function shouldAdoptExternal(revision: PreferenceRevision | null): boolean {
  if (latestChoice === null) return true;
  if (revision === null) return false;
  return compareRevisions(revision, latestChoice) > 0;
}

function noteAdopted(revision: PreferenceRevision | null): void {
  if (revision !== null && (latestChoice === null || compareRevisions(revision, latestChoice) > 0)) {
    latestChoice = revision;
  }
}

/**
 * 采纳外部 revision 后同步其落盘状态：共享 REV 键已持有它才算持久（通道广播
 * 的 revision 可能因发起者配额失败而未落盘——发起者关闭后，存活窗口要能在
 * 快照握手中转发它，#14774 Codex follow-up）。
 */
function syncRevDurable(revision: PreferenceRevision): void {
  try {
    revDurable = localStorage.getItem(STORAGE_REV_KEY) === encodeRevision(revision);
  } catch {
    // 读不到存储时按未落盘处理：宁可多回发快照，也不让基线缺口静默丢失。
    revDurable = false;
  }
}

/** Only the display preference is persisted; quota data and session identity are not stored. */
export function getUsageChipCollapsed(): boolean {
  // 写不进去时（配额满、隐私模式）以本次会话内的选择为准，不回落到默认值。
  if (!canPersistPreference) return memoryPreference ?? true;
  try {
    return localStorage.getItem(STORAGE_KEY) !== 'false';
  } catch {
    return memoryPreference ?? true;
  }
}

/** Test-only: drop the in-memory preference so each case starts from storage again. */
export function __resetUsageChipCollapsedForTests(): void {
  memoryPreference = null;
  canPersistPreference = true;
  latestChoice = null;
  revDurable = true;
}

/**
 * Another window persisted a value, so this renderer's failed-write fallback is
 * obsolete and the shared storage wins again. Registered once at module load —
 * the hook's own storage listener dies with its effect, and an event landing
 * while every chip is unmounted must still lift the fallback before a remounting
 * initializer reads the preference. 调用方先用 revision 门禁判定先后。
 */
function adoptExternalPreferenceWrite(): void {
  memoryPreference = null;
  canPersistPreference = true;
}

/**
 * 本窗口的失败写入快照回发：晚开的渲染进程收不到历史广播（BroadcastChannel
 * 不回放），靠它对齐仍在用的旧窗口。两种非持久态都要回发——值+选择都在内存
 * （写入失败）回 memory；值已落盘、revision 写入失败时回 persisted（共享存储
 * 的值已是新值，语义为真），让晚开窗口经同一门禁补上缺失的 revision 基线，
 * 否则时钟回拨后它的首写会落到比在场窗口更旧的序、被拒绝的同时已覆盖共享
 * 存储（#14774 Codex follow-up）。
 */
type MemorySnapshotReply =
  | { type: 'memory'; value: boolean; revision: PreferenceRevision }
  | { type: 'persisted'; revision: PreferenceRevision };

function buildMemorySnapshotReply(): MemorySnapshotReply | null {
  if (latestChoice === null) return null;
  if (!canPersistPreference) {
    if (memoryPreference === null) return null;
    return { type: 'memory', value: memoryPreference, revision: latestChoice };
  }
  if (!revDurable) return { type: 'persisted', revision: latestChoice };
  return null;
}

/**
 * 处理一条外部持久化信号（BroadcastChannel 消息）。迟到/回放的旧信号直接忽略，
 * 不清本窗口的失败写入回退、不触发同步——否则 A 窗口排队的旧 `persisted` 会
 * 清掉 B 更新的本地选择，而 A 可能已采纳 B 的 memory 广播，双窗口从此分叉
 * （#14774 Codex follow-up）。jsdom 没有 BroadcastChannel，测试经
 * `__receiveExternalPreferenceSignalForTests` 走同一个入口。
 */
function handleExternalSignal(data: unknown): void {
  if (data === 'persisted') {
    // 旧窗口的裸信号无版本可比，只在本地没有更晚选择时采纳。
    if (!shouldAdoptExternal(null)) return;
    adoptExternalPreferenceWrite();
    window.dispatchEvent(new Event(CHANGE_EVENT));
    return;
  }
  if (typeof data !== 'object' || data === null) return;
  const type = (data as { type?: unknown }).type;
  if (type === 'snapshot-request') {
    // 请求本身不是选择，不走 revision 门禁；持有失败写入回退时立即回发。
    const reply = buildMemorySnapshotReply();
    if (reply !== null) preferenceChannel?.postMessage(reply);
    return;
  }
  const revision = parseRevision((data as { revision?: unknown }).revision);
  if (type === 'persisted') {
    if (revision === null || !shouldAdoptExternal(revision)) return;
    noteAdopted(revision);
    syncRevDurable(revision);
    adoptExternalPreferenceWrite();
    window.dispatchEvent(new Event(CHANGE_EVENT));
    return;
  }
  if (type === 'memory' && typeof (data as { value?: unknown }).value === 'boolean') {
    if (!shouldAdoptExternal(revision)) return;
    noteAdopted(revision);
    // memory 广播来自失败写入回退：其 revision 从未落盘。
    revDurable = false;
    canPersistPreference = false;
    memoryPreference = (data as { value: boolean }).value;
    window.dispatchEvent(new CustomEvent<boolean>(CHANGE_EVENT, { detail: (data as { value: boolean }).value }));
  }
}

/**
 * 处理一条跨窗口 storage 事件；返回是否真正采纳（true 时调用方再同步本实例
 * state）。STORAGE_KEY 的值事件不携带版本，本窗口有更晚选择时先不采纳，由
 * 随后到达的 REV 事件（携带 revision）决定先后。
 */
function consumeExternalStorageEvent(event: StorageEvent): boolean {
  if (event.key === STORAGE_REV_KEY) {
    const revision = parseRevision(event.newValue);
    if (!shouldAdoptExternal(revision)) {
      // 与已采纳 revision 相同的重复事件仍要同步本实例（模块级监听先于
      // effect 监听运行，已翻转全局量、更新了 latestChoice）；只有严格更旧
      // 的信号才整体忽略，不触发任何同步。
      if (
        revision !== null
        && latestChoice !== null
        && compareRevisions(revision, latestChoice) === 0
      ) {
        return true;
      }
      return false;
    }
    noteAdopted(revision);
    // REV 事件的 newValue 来自共享存储本身，落盘无疑。
    revDurable = true;
    adoptExternalPreferenceWrite();
    return true;
  }
  if (event.key === STORAGE_KEY) {
    if (!shouldAdoptExternal(null)) return false;
    adoptExternalPreferenceWrite();
    return true;
  }
  if (event.key !== null) return false;
  // storage 整体被清空：失败写入回退失去对照，沿用既有语义直接采纳。
  adoptExternalPreferenceWrite();
  return true;
}

// BroadcastChannel does not consume storage quota, so it can announce even a
// same-value write when the revision key cannot be allocated. Keep it alive
// while chips are unmounted so a failed-write fallback can still be cleared.
let preferenceChannel: BroadcastChannel | null = null;
if (typeof window !== 'undefined') {
  // 全新渲染进程从共享存储播种 durable 基线：OS 时钟回拨后，未播种的首次本地
  // revision 会早于已发出的 persisted revision，其他窗口按门禁拒绝它、共享存储
  // 里的序也被回退（#14774 Codex follow-up）。播种后 nextLocalRevision 沿用
  // 既有回拨逻辑保持单调。
  try {
    const seeded = parseRevision(localStorage.getItem(STORAGE_REV_KEY));
    if (seeded !== null) {
      latestChoice = seeded;
      revDurable = true; // 播种自共享存储，落盘无疑。
    }
  } catch {
    // Storage unavailable: start without a baseline, as before.
  }
  try {
    if (typeof window.BroadcastChannel === 'function') {
      preferenceChannel = new window.BroadcastChannel('usage-chip-collapsed');
      preferenceChannel.addEventListener('message', (event: MessageEvent) => {
        handleExternalSignal(event.data);
      });
      // 晚开的窗口收不到历史广播：开通道即请求在场渲染进程的失败写入快照，
      // 回发走同一 revision 门禁（更旧的快照自动被拒）。
      try {
        preferenceChannel.postMessage({ type: 'snapshot-request' });
      } catch {
        // 握手失败时退回 storage 初值，不影响本窗口工作。
      }
    }
  } catch {
    // Storage events remain available if the channel cannot be opened.
  }
  window.addEventListener('storage', (event: StorageEvent) => {
    consumeExternalStorageEvent(event);
  });
}

/** Test-only: jsdom 没有 BroadcastChannel，用它把信号送进生产处理入口。 */
export function __receiveExternalPreferenceSignalForTests(data: unknown): void {
  handleExternalSignal(data);
}

/** Test-only: 暴露快照回发内容，验证请求-应答握手构造的信号。 */
export function __snapshotReplyForTests(): MemorySnapshotReply | null {
  return buildMemorySnapshotReply();
}

/** Task and plugin-engine usage chips share one local collapse preference (#14690). */
export function useUsageChipCollapsed() {
  const [collapsed, setCollapsedState] = useState(getUsageChipCollapsed);

  const setCollapsed = useCallback((next: boolean) => {
    setCollapsedState(next);
    // 本地选择先于持久化结果成立：它必须比本窗口已知的一切都新，此后到达的
    // 迟到信号（含随后 setItem 失败时仍在排队的旧 `persisted`/旧 REV 事件）
    // 不得覆盖它（#14774 Codex follow-up）。
    const revision = nextLocalRevision();
    latestChoice = revision;
    try {
      localStorage.setItem(STORAGE_KEY, String(next));
      canPersistPreference = true;
      memoryPreference = null;
    } catch {
      // Keep this session's choice even if the chip remounts without storage.
      canPersistPreference = false;
      memoryPreference = next;
    }
    if (canPersistPreference) {
      try {
        localStorage.setItem(STORAGE_REV_KEY, encodeRevision(revision));
        revDurable = true;
      } catch {
        revDurable = false;
        // BroadcastChannel below does not require storage allocation.
      }
      try {
        preferenceChannel?.postMessage({ type: 'persisted', revision });
      } catch {
        // A successful preference write still applies in this window.
      }
    } else {
      try {
        preferenceChannel?.postMessage({ type: 'memory', value: next, revision });
      } catch {
        // Keep this window's fallback even when cross-window messaging is unavailable.
      }
    }
    window.dispatchEvent(new CustomEvent<boolean>(CHANGE_EVENT, { detail: next }));
  }, []);

  useEffect(() => {
    const sync = () => {
      setCollapsedState(getUsageChipCollapsed());
    };
    const onChange = (event: Event) => {
      if (event instanceof CustomEvent && typeof event.detail === 'boolean') {
        setCollapsedState(event.detail);
      } else {
        sync();
      }
    };
    const onStorage = (event: StorageEvent) => {
      // 模块级监听已按 revision 门禁维护全局量；这里仅在真正采纳时同步本
      // 实例 state，迟到的旧事件不得把 state 拉回旧持久化值。
      if (!consumeExternalStorageEvent(event)) return;
      sync();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener(CHANGE_EVENT, onChange);
    // 初始化器读数与监听器挂上之间，其它窗口的写入事件没人接（模块级监听只清
    // fallback 全局量，不动本实例 state）。挂完立即对账一次；多数时候读到同一
    // 个值，是幂等的。
    sync();
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(CHANGE_EVENT, onChange);
    };
  }, []);

  return { collapsed, setCollapsed };
}
