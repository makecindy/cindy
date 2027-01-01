import { isProviderSharePeer } from '@cindy/device-link';
import type { GuestUsageSample } from '../../../../desktop/src/main/remote-agent/host/guestUsage.js';
import type {
  ProviderGroupUsageReportRow, ProviderPartyUsageStore, ProviderUsageParty,
} from '../../../../desktop/src/main/usage/providerPartyUsageStore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import { PROVIDER_GROUP_LOCAL_MEMBER_KEY } from '../../../../desktop/src/shared/providerGroup.js';
import { createPartyUsageFileWriter } from '../party-usage-file.js';
import type { SharePartyWrites } from './providerSharePartyGrantCore.js';
import type { ShareUsageLedgerWriter } from './providerShareUsageLedgerCore.js';

export const PROVIDER_SHARE_PARTY_USAGE_NOTES = {
  single: '同一写闸代次、同一 hold 代次、同一账号作用域（作用域键、O 下的 party 文件、本机设备号）内只有一个 party store 实例；本人、分组、设备、中继与报量的写入，属主视图、insights、属主额度和分组上报的读取都落到它，不再各自调用 currentProviderPartyUsageStore。写闸换代、进入 hold 或换号即换实例，旧实例的读口立即拒绝。',
  hold: 'hold 期间桌面接管 profile，会照常写同一个 party 文件：这期间读写都停；hold 只增 hold 代次、不让写闸换代，所以 hold 代次进实例键，解除后下次访问换新实例从磁盘重读，不会用旧内存整表覆盖桌面在 hold 期间写入的行。',
  gate: '写入只在注入的写闸事务里进行（与分享用量台账同一个写闸实例）：先核写闸检查、调用方准入和作用域，再同步改内存并立刻 flush；落盘完成后才 committed。store 用 transactionCheck 打开：不挂计时器，只在事务内 flush 时写，写临时文件前和替换前一刻同步再核本事务的检查，失权、换号、hold 或换代后旧事务不会写回；写盘失败 flush 会拒绝。改内存前失权则内存和磁盘都不动；改内存后出错（含替换前失权和写盘失败）就作废实例并拒绝，下次从磁盘重载。',
  grants: '本人、本机分组（local、group）、本账号设备遥控本机的用量（device，对应桌面 recordOwnerUsage）与同账号分组报量（acceptReport）走账号级窄入口 account.transact：不依赖分享运行时或中继，没开分享也照常累计；替分享来宾转发的中继用量（relay）走 writer.transact，保留分享授权。两条路径是同一个写闸、同一文件队列和同一个实例。',
  lane: '写闸队列外的读口只复用已有实例；同一文件有写入尚未落盘时不在队列外新建实例（否则会读到改写前的字节，后续写入再整表覆盖已提交的行），读口暂时拒绝，落盘后再读即可。',
  recovery: '实例第一次被读或写时先核文件：不存在按空表；存在但读不了、不是 JSON、版本不是 1 或 rows 不是数组都按预载失败处理，实例作废，读写全部拒绝，磁盘原样保留，修好后下次访问重新恢复。不改桌面 store 的解析与格式。',
  executor: '只记本机实际执行的用量：本人（local）与分组（group，只记到别人的分组，不能是本机）由会话归因决定；设备与中继用量按捕获时绑定的控制者记，换成别的对端、本机自己或换号后都拒绝，不替别的设备代报。分享对端（来宾或属主的分享标识）一律拒绝：来宾用量只进分享用量台账，要分享与回执授权，与桌面 recordGuestUsage 的分流一致，不会在 party 文件里再记一份。',
  reports: 'acceptReport 只能由已核验设备链接与同账号的分组入站调用（7a 的 assertBeforeCommit 经 admit 传入：设备链接、同账号、控制端在线、账号戳、hold、hold 代次与分组写权），admit 必填，在入队前、事务内和替换前一刻各核一次，任一次失败都不落盘、不记序号。分组属主收到成员报量时按认证的报送设备落 reported 行，报送设备不能是本机，local 成员键的行丢弃；同一设备按序号去重：在写闸同一文件队列里核序号，不大于已应用的（含并发重复）返回 false、不再写，调用方照桌面回 committed。没有用带 key 的事务，不占用写闸回执水位。序号水位只在实例内存里，与桌面一致。合装时直接接到 7a 分组入站的 acceptReportedUsage：7a 等它返回 true（已落盘）才按已提交回执回复，失败不记序号，成员重试。桌面同步 void 的 replaceReportedUsage 不等落盘，不能拿来代替。',
  reporter: 'reporter() 给分组上报读本机的分组行，只交已落盘的数据：写入改内存前先留一份分组行底稿，落盘期间上报的属主名单和行都取底稿，写完（committed）才读到新值；写盘失败或写权撤销则作废实例，下次从磁盘重读，所以没落盘的用量不会报出去。日期窗口沿用 store 的 groupReport。落盘后才触发通知，通知带上写入时的账号，只发给钉住同一账号的上报器：落盘那一刻边界未定也不丢通知，换号后也不会通知到新账号的上报器。上报器随后按最新数据再报；读行被拒（hold、换代、换号，或实例在落盘中途被作废）时上报器保留待报项自己重试。创建上报器要能读到属主名单，hold、边界未定、文件读不了，或同一文件还有旧实例的写入没落盘时会直接抛错，调用方须在恢复后重建，不能当作没有待报。属主视图和额度读口不变，落盘期间仍读当前实例。',
  views: 'partyUsage() 返回按当前代次与账号钉住的只读视图（同一作用域内是同一对象），读方法每次核作用域和写闸状态，写方法一律拒绝；作用域一变旧视图立即报 PRECONDITION_FAILED。current() 只在已恢复（或可同步恢复）时返回视图，给需要「可读证明」的额度判断。',
} as const;

type Check = () => void;
type Store = ProviderPartyUsageStore;

export interface PartyUsageScope {
  readonly key: string;
  readonly file: string;
  readonly self: string | null;
}

export interface PartyUsageRecord {
  kind: string;
  providerId: string;
  memberKey: string;
  samples: readonly GuestUsageSample[];
}

export interface PartyGroupUsageRecord extends PartyUsageRecord {
  groupDeviceId: string;
}

export interface PartyGroupReport {
  seq: number;
  sinceDay: string | null;
  rows: readonly ProviderGroupUsageReportRow[];
}

export interface SharePartyUsageSources {
  writer: ShareUsageLedgerWriter;
  account: SharePartyWrites;
  scope(): PartyUsageScope | null;
  holdGeneration(): number;
  isProfileHeld(): boolean;
  open(file: string, options: { transactionCheck(): void }): Store;
  inspect(file: string): void;
  groupUsageChanged?(ownerDeviceId: string, day: string, account: string): void;
}

interface Instance {
  readonly key: string;
  readonly file: string;
  store: Store;
  readonly reports: Map<string, number>;
  readonly othersWrote: number;
  saved: ReadonlyMap<string, ProviderGroupUsageReportRow[]> | null;
  recovered: boolean;
  dropped: boolean;
  guard: Check | null;
}

interface WriteOptions {
  account: string;
  admit?: Check;
  grant: 'account' | 'share';
}

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider share scope changed');
}

function unreadable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider usage history could not be loaded; it was left unchanged');
}

function unsaved(cause: unknown): never {
  if (isIpcError(cause)) throw cause;
  throwIpcError('INTERNAL', 'Provider usage could not be saved; it was not recorded', { cause });
}

function saving(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider usage is being saved; try again');
}

function refused(): never {
  throwIpcError('PERMISSION_DENIED', 'Usage can only be recorded by the device that ran it');
}

function readOnly(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider usage views are read-only');
}

function accountOf(scope: PartyUsageScope): string {
  return JSON.stringify([scope.key, scope.file, scope.self]);
}

function usable(usage: PartyUsageRecord): boolean {
  return !!usage.kind && !!usage.providerId && !!usage.memberKey && usage.samples.length > 0;
}

function groupRows(store: Store): ReadonlyMap<string, ProviderGroupUsageReportRow[]> {
  return new Map(store.groupOwners().map(owner => [owner, store.groupReport(owner, null)]));
}

export function createSharePartyUsage(sources: SharePartyUsageSources) {
  const { writer } = sources;
  let cache: Instance | null = null;
  let reader: { key: string; view: Store } | null = null;
  let recoveries = 0;
  const saves = new Map<string, number>();
  const files = createPartyUsageFileWriter();

  const keyOf = (scope: PartyUsageScope) => JSON.stringify([writer.state().generation, sources.holdGeneration(), accountOf(scope)]);

  function drop(instance: Instance) {
    instance.dropped = true;
    if (cache === instance) cache = null;
  }

  function acquire(key: string, scope: PartyUsageScope): Instance {
    const othersWrote = files.othersWrote(scope.file);
    if (cache && cache.key === key && !cache.dropped && cache.othersWrote === othersWrote) return cache;
    const reports = cache?.key === key ? cache.reports : new Map<string, number>();
    if (cache) drop(cache);
    const instance = { key, file: scope.file, reports, othersWrote, saved: null, recovered: false, dropped: false, guard: null } as unknown as Instance;
    instance.store = sources.open(scope.file, { transactionCheck: () => (instance.guard ?? changed)() });
    cache = instance;
    return instance;
  }

  function recover(instance: Instance) {
    if (instance.recovered) return;
    try {
      sources.inspect(instance.file);
      instance.store.groupOwners();
    } catch {
      drop(instance);
      unreadable();
    }
    instance.recovered = true;
    recoveries++;
  }

  function live(key: string): Store {
    const scope = sources.scope();
    if (!scope || writer.state().phase !== 'open' || keyOf(scope) !== key) changed();
    if (!(cache && cache.key === key && !cache.dropped) && saves.has(scope.file)) saving();
    const instance = acquire(key, scope);
    recover(instance);
    return instance.store;
  }

  function currentKey(): string | null {
    const scope = sources.scope();
    return scope && writer.state().phase === 'open' && !sources.isProfileHeld() ? keyOf(scope) : null;
  }

  const dead: Store = Object.freeze({
    record: changed, replaceReported: changed, flush: changed, query: changed, history: changed,
    tokenSnapshot: changed, groupOwners: changed, groupReport: changed, providerYears: changed,
  });

  function readerFor(key: string): Store {
    if (reader?.key === key) return reader.view;
    const view: Store = Object.freeze({
      query: (...args: Parameters<Store['query']>) => live(key).query(...args),
      history: (...args: Parameters<Store['history']>) => live(key).history(...args),
      tokenSnapshot: (...args: Parameters<Store['tokenSnapshot']>) => live(key).tokenSnapshot(...args),
      groupOwners: () => live(key).groupOwners(),
      groupReport: (...args: Parameters<Store['groupReport']>) => live(key).groupReport(...args),
      providerYears: () => live(key).providerYears(),
      record: readOnly,
      replaceReported: readOnly,
      flush: readOnly,
    });
    reader = { key, view };
    return view;
  }

  function partyUsage(): Store {
    const key = currentKey();
    return key ? readerFor(key) : dead;
  }

  function current(): Store | null {
    const key = currentKey();
    if (!key) return null;
    try {
      live(key);
    } catch {
      return null;
    }
    return readerFor(key);
  }

  async function write<T>(mutate: (instance: Instance) => T | null, options: WriteOptions): Promise<T | null> {
    options.admit?.();
    const scope = sources.scope() ?? changed();
    if (accountOf(scope) !== options.account) changed();
    const key = keyOf(scope);
    const transact = options.grant === 'account' ? sources.account.transact.bind(sources.account) : writer.transact.bind(writer);
    const receipt = await transact<T | null>(scope.file, tx => files.write(scope.file, async () => {
      const check = () => {
        tx.check();
        options.admit?.();
        const now = sources.scope();
        if (!now || keyOf(now) !== key) changed();
      };
      check();
      const instance = acquire(key, scope);
      recover(instance);
      check();
      saves.set(scope.file, (saves.get(scope.file) ?? 0) + 1);
      instance.guard = check;
      try {
        let value: T | null;
        let flushing: Promise<void> | null = null;
        try {
          instance.saved = groupRows(instance.store);
          value = mutate(instance);
          if (value !== null) flushing = instance.store.flush();
        } catch (error) {
          drop(instance);
          throw error;
        }
        if (!flushing) return null;
        try {
          await flushing;
        } catch (error) {
          drop(instance);
          unsaved(error);
        }
        tx.committed(value);
        return value;
      } finally {
        instance.guard = null;
        instance.saved = null;
        const left = (saves.get(scope.file) ?? 1) - 1;
        if (left > 0) saves.set(scope.file, left);
        else saves.delete(scope.file);
      }
    }));
    return receipt.value;
  }

  function snapshot(usage: PartyUsageRecord): PartyUsageRecord {
    return { kind: usage.kind, providerId: usage.providerId, memberKey: usage.memberKey, samples: structuredClone([...usage.samples]) };
  }

  function record(party: ProviderUsageParty, usage: PartyUsageRecord, options: WriteOptions): Promise<string | null> {
    const copy = snapshot(usage);
    return write(instance => instance.store.record(party, copy), options);
  }

  function capture(): string {
    return accountOf(sources.scope() ?? changed());
  }

  function recorder(admit?: Check) {
    const account = capture();
    const self = () => sources.scope()?.self ?? null;
    return {
      async local(usage: PartyUsageRecord): Promise<string | null> {
        if (!usable(usage)) return null;
        return record({ kind: 'local' }, usage, { account, admit, grant: 'account' });
      },
      async group(usage: PartyGroupUsageRecord): Promise<string | null> {
        if (!usable(usage)) return null;
        const owner = usage.groupDeviceId;
        if (!owner || owner === self() || usage.memberKey === PROVIDER_GROUP_LOCAL_MEMBER_KEY) refused();
        const day = await record({ kind: 'group', deviceId: owner }, usage, { account, admit, grant: 'account' });
        if (day) sources.groupUsageChanged?.(owner, day, account);
        return day;
      },
    };
  }

  function captureDevice(controller: string, via: 'device' | 'relay', admit?: Check) {
    const scope = sources.scope() ?? changed();
    if (via !== 'device' && via !== 'relay') refused();
    if (!controller || controller === scope.self || isProviderSharePeer(controller)) refused();
    const account = accountOf(scope);
    const grant = via === 'device' ? 'account' : 'share';
    admit?.();
    return {
      async record(peer: string, usage: PartyUsageRecord): Promise<string | null> {
        if (peer !== controller) refused();
        if (!usable(usage)) return null;
        return record({ kind: via, deviceId: controller }, usage, { account, admit, grant });
      },
    };
  }

  async function acceptReport(controller: string, report: PartyGroupReport, admit: Check): Promise<boolean> {
    const scope = sources.scope() ?? changed();
    if (!controller || controller === scope.self || typeof admit !== 'function') refused();
    if (!Number.isSafeInteger(report.seq) || report.seq < 0) throwIpcError('INVALID_PARAMS', 'Invalid usage report');
    const sinceDay = report.sinceDay;
    const rows = report.rows.filter(row => row.memberKey !== PROVIDER_GROUP_LOCAL_MEMBER_KEY).map(row => ({ ...row }));
    const applied = await write(instance => {
      if ((instance.reports.get(controller) ?? -1) >= report.seq) return null;
      instance.store.replaceReported(controller, sinceDay, rows);
      instance.reports.set(controller, report.seq);
      return true;
    }, { account: accountOf(scope), admit, grant: 'account' });
    return applied === true;
  }


  function reporter() {
    const account = capture();
    const assertCurrent = () => {
      const scope = sources.scope();
      if (!scope || accountOf(scope) !== account) changed();
    };
    const read = () => {
      assertCurrent();
      const store = live(currentKey() ?? changed());
      return { store, saved: cache?.saved ?? null };
    };
    return {
      account,
      assertCurrent,
      owners(): string[] {
        const { store, saved } = read();
        return saved ? [...saved.keys()] : store.groupOwners();
      },
      rows(ownerDeviceId: string, sinceDay: string | null): ProviderGroupUsageReportRow[] {
        const { store, saved } = read();
        if (!saved) return store.groupReport(ownerDeviceId, sinceDay);
        const days = new Set(store.groupReport(ownerDeviceId, sinceDay).map(row => row.day));
        return (saved.get(ownerDeviceId) ?? []).filter(row => days.has(row.day));
      },
    };
  }

  return {
    recorder,
    captureDevice,
    acceptReport,
    reporter,
    views: { partyUsage, current },
    invalidate() {
      if (cache) drop(cache);
    },
    state() {
      const key = currentKey();
      return { ready: !!key && !!cache && cache.key === key && cache.recovered && !cache.dropped, recoveries };
    },
  };
}

export type SharePartyUsage = ReturnType<typeof createSharePartyUsage>;
