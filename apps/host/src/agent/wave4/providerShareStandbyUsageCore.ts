import { parseProviderSharePeer, providerShareGuestPeer, ProviderShareScopeChangedError } from '@cindy/device-link';
import {
  classifyStandbySyncFailure, createStandbySyncBackoff, expectedErrorsForStandbyProbe, STANDBY_USAGE_REPORT_BACKOFF_MAX_ENTRIES,
} from '../../../../desktop/src/main/device-link/providerShareAvailabilityBackoff.js';
import { providerUsageLocalDay } from '../../../../desktop/src/main/usage/providerUsageDates.js';
import { StandbyFileError, createStandbyFileStore, type StandbyFileIo, type StandbyFileStore } from './providerShareStandbyFileCore.js';

export const PROVIDER_SHARE_STANDBY_USAGE_NOTES = {
  scope: '执行机本机待报用量：桌面 recordStandbyUsage／flushStandbyUsage 的 Host 版，沿用 provider-share-standby-usage.json（{ entries }，同上限）。只管本机队列的记录与上报，不碰属主机的发布与导入，也不碰执行权限。',
  report: '每一行在真正发出前逐项核对：键与分享、代次、日期、模型一致；成员、来宾设备、会话、代次、计数、序号合法；来宾不是本机；本机经执行证据端口确认是该会话的实际执行机；旧路由明确允许且该分享没有 Agent-Net 证据。任一不符就留在队列里不发，不代报。执行证据分两段：record 当场要求端口明确答 executor（缺、unknown、抛错都拒绝）；flush 与发前钩子里，本机本账号作用域队列文件里已落盘的合法行本身就是证据，只有端口明确答 not-executor 才拦，unknown、端口缺失、抛错不拦，重启后的行与旧桌面版升级留下的行才能结算。',
  complete: 'complete 只在没有失败、没有退避中、没有超出本批的待发行、也没有「已改动」的行时为真；永久跳过的行（invalid-row、agent-net、not-executor）只作诊断，不挡整轮完整；路由读不出（route-unknown：端口为空、抛错）照样不发，但整轮不算完整。旧路由明确不允许时没有可报的，整轮算完整，读不出时不算。选批阶段每个分享只查一次路由，发送前逐行现查。',
  late: '上报时不再查委托是否有效，也不要求持久执行记录；委托撤销或过期后迟到用量照常结算，上报路径不调用任何授权、续租或恢复执行的端口。',
  batch: '同一批里每一行前后都重核作用域与写权；换代、换号、失权立即停止，剩余行不发也不写确认，本行已发未确认的留着，下次原样重报（同一序号、同一累计值，服务端按序号去重）。',
} as const;

const COUNTERS = ['turns', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreateTokens', 'sdkCostUsd'] as const;
type Counter = (typeof COUNTERS)[number];
export const STANDBY_USAGE_MAX_BYTES = 32 * 1024 * 1024;
export const STANDBY_USAGE_MAX_ROWS = 20_000;
const BATCH_LIMIT = 100;
const RETENTION_MS = 400 * 86_400_000;

export interface StandbyUsageSample { model: string; turns: number; inputTokens: number; outputTokens: number;
  cacheReadTokens: number; cacheCreateTokens: number; sdkCostUsd: number }
export interface StandbyUsageIdentity { shareId: string; memberId: string; guestDeviceId: string; sessionId: string; generation: string }
export interface StandbyUsageRow extends StandbyUsageIdentity {
  id: string; kind: string; providerId: string; executorDeviceId: string; day: string; model: string; sequence: number;
  totals: Record<Counter, number>; sent?: number; memberKey?: string;
}
export interface StandbyUsageRoutes {
  allowsLegacy(): boolean;
  route(shareId: string): unknown;
}
export type StandbyExecutorEvidence = 'executor' | 'not-executor' | 'unknown';
type Guard = { current(): void; check(): void; signal: AbortSignal };
type SendOptions = { beforeSend(): void; signal: AbortSignal; expectedErrors?: readonly { status: number }[] };

export interface StandbyUsageScope {
  readonly owner: string;
  readonly device: string;
  readonly endpoint: string;
  readonly signal: AbortSignal;
  guard(): Guard;
  routes(): StandbyUsageRoutes | null;
  executor?(identity: Readonly<StandbyUsageIdentity>): StandbyExecutorEvidence;
  send(shareId: string, row: Readonly<StandbyUsageRow>, options: SendOptions): Promise<void>;
}

export type StandbyUsageSkip = 'invalid-row' | 'agent-net' | 'not-executor' | 'route-unknown' | 'backoff' | 'changed';
export interface StandbyUsageFlushResult {
  sent: number;
  failed: number;
  complete: boolean;
  deferred: number;
  retryAfterMs: number | null;
  skipped: { key: string; reason: StandbyUsageSkip }[];
  legacy: boolean;
}

export class StandbyUsageRefusedError extends Error {
  constructor(readonly reason: StandbyUsageSkip | 'identity' | 'sample') {
    super(`Standby usage refused: ${reason}`);
    this.name = 'StandbyUsageRefusedError';
  }
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 && value.trim() === value;
}

function counter(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

const WHOLE = ['turns', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreateTokens'] as const;

function validCounters(totals: Record<Counter, number>): boolean {
  return COUNTERS.every(name => counter(totals[name])) && WHOLE.every(name => Number.isSafeInteger(totals[name]));
}

export function validStandbyUsageFileRow(row: unknown): row is StandbyUsageRow {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
  const { sequence, totals } = row as Record<string, unknown>;
  return Number.isSafeInteger(sequence) && !!totals && typeof totals === 'object' &&
    COUNTERS.every(name => counter((totals as Record<string, unknown>)[name]));
}

export function standbyUsageKey(identity: Pick<StandbyUsageIdentity, 'shareId' | 'generation'>, day: string, model: string): string {
  return JSON.stringify([identity.shareId, identity.generation, day, model]);
}

function realDay(day: unknown): day is string {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const [year, month, date] = day.split('-').map(Number);
  const probe = new Date(Date.UTC(year, month - 1, date));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === date;
}

export function createStandbyUsageStore(io: StandbyFileIo) {
  return createStandbyFileStore<StandbyUsageRow>({
    io, field: 'entries', validRow: validStandbyUsageFileRow, maxBytes: STANDBY_USAGE_MAX_BYTES, maxRows: STANDBY_USAGE_MAX_ROWS,
  });
}

export function createStandbyUsageCore(scope: StandbyUsageScope, live: () => StandbyUsageScope | null,
  file: StandbyFileStore<StandbyUsageRow>, now: () => number, dayOf: (at: number) => string = providerUsageLocalDay) {
  const { owner, device, endpoint, signal } = scope;
  const backoff = createStandbySyncBackoff({ now, maxEntries: STANDBY_USAGE_REPORT_BACKOFF_MAX_ENTRIES });
  const cursors = new Map<string, string>();
  let flushing: Promise<StandbyUsageFlushResult> | undefined;

  function assertLive(guard: Guard) {
    signal.throwIfAborted();
    guard.signal.throwIfAborted();
    guard.current();
    if (live() !== scope || scope.owner !== owner || scope.device !== device || scope.endpoint !== endpoint) {
      throw new ProviderShareScopeChangedError();
    }
  }

  function peer(identity: StandbyUsageIdentity) {
    const { shareId, memberId, guestDeviceId } = identity;
    if (![shareId, memberId, guestDeviceId, identity.sessionId, identity.generation].every(identifier)) return null;
    try {
      const id = providerShareGuestPeer(shareId, memberId, guestDeviceId);
      const parsed = parseProviderSharePeer(id);
      return parsed?.role === 'guest' && parsed.shareId === shareId && parsed.memberId === memberId &&
        parsed.deviceId === guestDeviceId && guestDeviceId !== device ? id : null;
    } catch {
      return null;
    }
  }

  function invalid(key: string, row: StandbyUsageRow): boolean {
    if (!peer(row) || !identifier(row.model) || !realDay(row.day) || key !== standbyUsageKey(row, row.day, row.model)) return true;
    if (!Number.isSafeInteger(row.sequence) || row.sequence < 1) return true;
    if (row.sent !== undefined && (!Number.isSafeInteger(row.sent) || row.sent < 0 || row.sent > row.sequence)) return true;
    if (row.day < dayOf(now() - RETENTION_MS) || row.day > dayOf(now() + 86_400_000)) return true;
    return !validCounters(row.totals);
  }

  type RouteAnswer = 'free' | 'agent-net' | 'unknown';
  function routeMemo() {
    let gate: RouteAnswer | undefined;
    const shares = new Map<string, RouteAnswer>();
    const ask = (probe: (routes: StandbyUsageRoutes) => RouteAnswer): RouteAnswer => {
      try {
        const routes = scope.routes();
        return routes ? probe(routes) : 'unknown';
      } catch { return 'unknown'; }
    };
    return {
      gate(): RouteAnswer {
        if (gate === undefined) gate = ask(routes => routes.allowsLegacy() ? 'free' : 'agent-net');
        return gate;
      },
      share(shareId: string): RouteAnswer {
        let answer = shares.get(shareId);
        if (answer === undefined) {
          answer = ask(routes => routes.route(shareId) ? 'agent-net' : 'free');
          shares.set(shareId, answer);
        }
        return answer;
      },
    };
  }

  function evidence(row: StandbyUsageRow, memo = routeMemo()): StandbyUsageSkip | null {
    const gate = memo.gate();
    if (gate !== 'free') return gate === 'agent-net' ? 'agent-net' : 'route-unknown';
    const share = memo.share(row.shareId);
    if (share !== 'free') return share === 'agent-net' ? 'agent-net' : 'route-unknown';
    try { return scope.executor?.(row) === 'not-executor' ? 'not-executor' : null; } catch { return null; }
  }

  function assertExecutor(identity: StandbyUsageIdentity) {
    let proof: StandbyExecutorEvidence | undefined;
    try { proof = scope.executor?.(identity); } catch { proof = undefined; }
    if (proof !== 'executor') throw new StandbyUsageRefusedError('not-executor');
  }

  async function record(identity: StandbyUsageIdentity, samples: readonly StandbyUsageSample[]) {
    const guard = scope.guard();
    assertLive(guard);
    if (!peer(identity)) throw new StandbyUsageRefusedError('identity');
    if (samples.some(sample => !identifier(sample.model) || !validCounters(sample))) {
      throw new StandbyUsageRefusedError('sample');
    }
    assertExecutor(identity);
    const check = () => { guard.check(); assertLive(guard); assertExecutor(identity); };
    for (let attempt = 0; ; attempt++) {
      check();
      const view = file.ready();
      const day = dayOf(now());
      const cutoff = dayOf(now() - RETENTION_MS);
      const rows = new Map<string, StandbyUsageRow | null>();
      for (const key of Object.keys(view.rows)) if (view.rows[key].day < cutoff) rows.set(key, null);
      const current = (key: string) => rows.has(key) ? rows.get(key) ?? undefined : view.rows[key];
      for (const sample of samples) {
        const key = standbyUsageKey(identity, day, sample.model);
        const old = current(key);
        const totals = Object.fromEntries(COUNTERS.map(name => [name, (old?.totals[name] ?? 0) + sample[name]])) as Record<Counter, number>;
        rows.set(key, { ...identity, day, model: sample.model, totals, sequence: (old?.sequence ?? 0) + 1,
          id: '', kind: '', providerId: '', executorDeviceId: '', ...(old?.sent === undefined ? {} : { sent: old.sent }) });
      }
      try {
        await file.replaceRows([...rows].map(([key, next]) => ({ key, expected: view.version(key), next })), check);
        return;
      } catch (error) {
        if (!(error instanceof StandbyFileError) || error.code !== 'CONFLICT' || attempt >= 2) throw error;
      }
    }
  }

  function plan(rows: Readonly<Record<string, StandbyUsageRow>>, result: StandbyUsageFlushResult, memo: ReturnType<typeof routeMemo>, waits: number[]): string[] {
    const groups = new Map<string, string[]>();
    for (const key of Object.keys(rows)) {
      const row = rows[key];
      if (row.sent === row.sequence) continue;
      if (invalid(key, row)) { result.skipped.push({ key, reason: 'invalid-row' }); continue; }
      const blocked = evidence(row, memo);
      if (blocked) { result.skipped.push({ key, reason: blocked }); continue; }
      const wait = backoff.remaining(JSON.stringify([owner, endpoint, row.shareId, key]));
      if (wait > 0) { waits.push(wait); result.skipped.push({ key, reason: 'backoff' }); continue; }
      groups.set(row.shareId, [...(groups.get(row.shareId) ?? []), key]);
    }
    const queues = [...groups].map(([shareId, keys]) => {
      const last = cursors.get(JSON.stringify([owner, endpoint, shareId]));
      const at = last === undefined ? -1 : keys.indexOf(last);
      return at >= 0 ? [...keys.slice(at + 1), ...keys.slice(0, at + 1)] : keys;
    });
    const picked: string[] = [];
    for (let offset = 0; picked.length < BATCH_LIMIT; offset++) {
      let added = false;
      for (const queue of queues) {
        if (offset < queue.length && picked.length < BATCH_LIMIT) { picked.push(queue[offset]); added = true; }
      }
      if (!added) break;
    }
    result.deferred = queues.reduce((total, queue) => total + queue.length, 0) - picked.length;
    return picked;
  }

  async function acknowledge(key: string, sequence: number, guard: Guard) {
    const check = () => { guard.check(); assertLive(guard); };
    for (let attempt = 0; ; attempt++) {
      check();
      const view = file.ready();
      const current = Object.hasOwn(view.rows, key) ? view.rows[key] : undefined;
      if (!current || (current.sent ?? 0) >= sequence || current.sequence < sequence) return;
      try {
        await file.replaceRow(key, view.version(key), { ...current, sent: sequence }, check);
        return;
      } catch (error) {
        if (!(error instanceof StandbyFileError) || error.code !== 'CONFLICT' || attempt >= 2) throw error;
      }
    }
  }

  async function run(): Promise<StandbyUsageFlushResult> {
    const guard = scope.guard();
    assertLive(guard);
    const result: StandbyUsageFlushResult = { sent: 0, failed: 0, complete: false, deferred: 0, retryAfterMs: null, skipped: [], legacy: true };
    const waits: number[] = [];
    const memo = routeMemo();
    const gate = memo.gate();
    if (gate !== 'free') {
      result.legacy = false;
      result.complete = gate === 'agent-net';
      return result;
    }
    const keys = plan(file.ready().rows, result, memo, waits);
    for (const key of keys) {
      assertLive(guard);
      const view = file.ready();
      const row = Object.hasOwn(view.rows, key) ? view.rows[key] : undefined;
      if (!row || row.sent === row.sequence) continue;
      const cursorKey = JSON.stringify([owner, endpoint, row.shareId]);
      cursors.delete(cursorKey);
      cursors.set(cursorKey, key);
      if (cursors.size > 1024) cursors.delete(cursors.keys().next().value!);
      if (invalid(key, row)) { result.skipped.push({ key, reason: 'invalid-row' }); continue; }
      const blocked = evidence(row);
      if (blocked) { result.skipped.push({ key, reason: blocked }); continue; }
      const backoffKey = JSON.stringify([owner, endpoint, row.shareId, key]);
      const prior = backoff.kind(backoffKey);
      let guarded = false;
      const beforeSend = () => {
        guard.check();
        assertLive(guard);
        const latest = file.ready();
        const again = Object.hasOwn(latest.rows, key) ? latest.rows[key] : undefined;
        if (!again || latest.version(key) !== view.version(key) || invalid(key, again)) throw new StandbyUsageRefusedError('changed');
        const blockedNow = evidence(again);
        if (blockedNow) throw new StandbyUsageRefusedError(blockedNow);
        guarded = true;
      };
      try {
        await scope.send(row.shareId, row, { beforeSend, signal: guard.signal,
          ...(prior ? { expectedErrors: expectedErrorsForStandbyProbe(prior) } : {}) });
        if (!guarded) throw new Error('Standby usage send skipped its pre-send check');
      } catch (error) {
        assertLive(guard);
        if (error instanceof StandbyUsageRefusedError) {
          result.skipped.push({ key, reason: error.reason === 'agent-net' || error.reason === 'not-executor' || error.reason === 'route-unknown' ? error.reason : 'changed' });
          continue;
        }
        const kind = classifyStandbySyncFailure(error);
        if (!kind) throw error;
        backoff.fail(backoffKey, kind);
        waits.push(backoff.remaining(backoffKey));
        result.failed += 1;
        continue;
      }
      await acknowledge(key, row.sequence, guard);
      backoff.success(backoffKey);
      result.sent += 1;
    }
    result.retryAfterMs = waits.length ? Math.max(0, Math.min(...waits)) : null;
    result.complete = result.failed === 0 && result.deferred === 0 &&
      result.skipped.every(item => item.reason === 'invalid-row' || item.reason === 'agent-net' || item.reason === 'not-executor');
    return result;
  }

  function flush(options: { fresh?: boolean } = {}): Promise<StandbyUsageFlushResult> {
    if (flushing) return options.fresh ? flushing.then(() => undefined, () => undefined).then(() => flush(options)) : flushing;
    const tracked: Promise<StandbyUsageFlushResult> = run().finally(() => { if (flushing === tracked) flushing = undefined; });
    flushing = tracked;
    return tracked;
  }

  return {
    record,
    flush,
    queued(): number {
      const view = file.view();
      if (view.status !== 'ready') throw new StandbyFileError('UNREADABLE', view.reason);
      return Object.values(view.rows).filter(row => row.sent !== row.sequence).length;
    },
  };
}
