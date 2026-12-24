import fs from 'node:fs';
import type { AgentEvent, Session } from '@cindy/maker-core';
import {
  activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending, ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import {
  observeUnbilledProviderPartyUsage, recordSessionProviderPartyUsage, type SessionProviderPartyUsageDeps,
} from '../../../desktop/src/main/maker-ipc/sessionProviderPartyUsage.js';
import {
  createProviderGroupUsageReporter, type ProviderGroupUsageReporter, type ProviderGroupUsageReporterDeps,
} from '../../../desktop/src/main/provider-group/usageReporter.js';
import { createProviderPartyUsageStore } from '../../../desktop/src/main/usage/providerPartyUsageStore.js';
import {
  createSharePartyGrant, type SharePartyAuthority, type SharePartyAuthoritySources, type SharePartyGrant,
} from '../agent/wave4/providerSharePartyGrantCore.js';
import { createSharePartyUsage, type SharePartyUsageSources } from '../agent/wave4/providerSharePartyUsageCore.js';
import { createSharePolicyInputs, type SharePolicyInputs } from '../agent/wave4/providerSharePolicyInputsCore.js';
import { createHostShareQuotaInputs, type HostShareQuotaInputs } from './provider-share-policy-inputs.js';
import type { HostShareUsageLedger } from './provider-share-usage.js';

export const HOST_SHARE_ATTRIBUTION_NOTES = {
  dormant: '本文件只提供工厂，不注册通道、不挂会话事件、不启动上报器、不新增计时器；第 7b 切换包按证据目录的合装步骤接入。',
  writer: 'writer 传分享用量台账用的同一个写闸实例，usage 传同一次组合的分享用量台账；本文件不另开写闸，也不另开分享用量实例。',
  grant: 'createHostPartyUsageGrant 用分享授权的同一组来源再建一份 B2 授权（authority 传 B2 的授权工厂，由 7b 命令合装注入），只把分享作用域换成「当前账号作用域键 + O/provider-usage-by-party.json」；合装把它的 authority 作为 B2 写闸工厂的授权，grant 交给本工厂。没开分享、没连中继时本人、本机分组、本账号设备与同账号分组报量照常累计，替分享来宾转发的中继用量和其他写入仍要分享授权；分享来宾的用量只进分享用量台账。账号级许可在云登录或本地模式下都可用，与桌面记 party 用量不看登录一致；未登录也不在本地模式时拒绝，分享授权仍要云登录。',
  hold: 'holdGeneration、isProfileHeld 传 B2 授权同源的 profile hold 代次与 hold 状态（7b 合装取 owned.profileHoldGeneration 与 lists.isProfileHeld）：hold 期间 party 读写都停，解除后换新实例从磁盘重读桌面在 hold 期间写入的行。',
  account: 'account 默认取当前账号作用域键与 O/provider-usage-by-party.json（与桌面 currentProviderPartyUsageStore 同一路径），边界未定时为空，读写都停。',
  session: 'session() 每个会话注册时捕获一次，钉住当时的账号；事件里的本人／分组归因沿用桌面 recordSessionProviderPartyUsage，远端执行与别人的代理会话不在本机记账。记账失败一律交给必填的 recordFailed，不吞掉也不重试：会话用量已按累计回执折成增量，重试可能重复计量。',
  views: 'ownerState.partyUsage 给属主视图，insights() 给 owner-access 的 usage 与 partyUsage，policy 给属主额度、成员额度和运行限额；三者读同一个 party 实例和同代分享用量读口。',
  reporter: 'groupReporter() 复用桌面分组报量器，只在调用时创建（计时器随之创建），钉住当时的账号：只报本机作为成员在别人分组里实际用的 group 行，发出前再核账号；换号后旧报量器读行即拒绝、收不到新账号的通知，切换包须在换号时 dispose。',
} as const;

const PARTY_USAGE_FILE = 'provider-usage-by-party.json';

type Check = () => void;

export function hostPartyUsageAccount(): { key: string; file: string } | null {
  if (isAppSessionBoundaryPending()) return null;
  return { key: activeOwnerScopeKey(), file: ownerScopedUserDataPath(PARTY_USAGE_FILE) };
}

export function hostPartyUsageLocal(): boolean {
  return getActiveAppSession().mode === 'local';
}

export function inspectPartyUsageFile(file: string): void {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const parsed = JSON.parse(text) as { version?: unknown; rows?: unknown } | null;
  if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 || !Array.isArray(parsed.rows)) {
    throw new Error('Unsupported provider usage file');
  }
}

export function createHostPartyUsageGrant(input: {
  share: SharePartyAuthority;
  sources: SharePartyAuthoritySources;
  authority(sources: SharePartyAuthoritySources): SharePartyAuthority;
  account?(): { key: string; file: string } | null;
  local?(): boolean;
}): SharePartyGrant {
  const account = input.account ?? hostPartyUsageAccount;
  const local = input.local ?? hostPartyUsageLocal;
  const { sources } = input;
  const scope = () => {
    const now = account();
    return now ? JSON.stringify([now.key, now.file]) : null;
  };
  return createSharePartyGrant({
    share: input.share,
    account: input.authority({
      lease: () => sources.lease(), leaseProfile: () => sources.leaseProfile(), ownerStamp: () => sources.ownerStamp(),
      holdGeneration: () => sources.holdGeneration(), policyGeneration: () => sources.policyGeneration(),
      isAuthenticated: () => sources.isAuthenticated() || local(), isBoundaryPending: () => sources.isBoundaryPending(),
      isProfileHeld: () => sources.isProfileHeld(), shareScope: scope, deliveryScope: scope,
    }),
    partyFile: () => account()?.file ?? null,
  });
}

export type HostShareAttributionPolicyInputs = Omit<SharePolicyInputs, 'partyUsage' | 'memberUsage'> & HostShareQuotaInputs;

export interface HostShareAttributionDeps {
  writer: SharePartyUsageSources['writer'];
  grant: Pick<SharePartyGrant, 'writes'>;
  usage: Pick<HostShareUsageLedger, 'views'>;
  selfDeviceId(): string | null;
  holdGeneration(): number;
  isProfileHeld(): boolean;
  session: Pick<SessionProviderPartyUsageDeps, 'providerOf' | 'bindingOf'>;
  account?(): { key: string; file: string } | null;
  groupUsageChanged?(ownerDeviceId: string, day: string): void;
  recordFailed(error: unknown): void;
  policy?: HostShareAttributionPolicyInputs;
}

export interface HostGroupUsageReporterDeps
  extends Pick<ProviderGroupUsageReporterDeps, 'now' | 'log' | 'setTimeout' | 'clearTimeout' | 'loadLastSeq' | 'saveLastSeq'> {
  send(ownerDeviceId: string, report: Parameters<ProviderGroupUsageReporterDeps['send']>[1], beforeSend: Check): Promise<void>;
}

export function createHostShareAttribution(deps: HostShareAttributionDeps) {
  const account = deps.account ?? hostPartyUsageAccount;
  const reporters = new Set<{ readonly assertCurrent: Check; readonly reporter: ProviderGroupUsageReporter }>();
  const party = createSharePartyUsage({
    writer: deps.writer,
    scope() {
      const scope = account();
      return scope ? { key: scope.key, file: scope.file, self: deps.selfDeviceId() ?? null } : null;
    },
    holdGeneration: () => deps.holdGeneration(),
    isProfileHeld: () => deps.isProfileHeld(),
    account: deps.grant.writes(deps.writer),
    open: (file, options) => createProviderPartyUsageStore(file, options),
    inspect: inspectPartyUsageFile,
    groupUsageChanged(owner, day) {
      deps.groupUsageChanged?.(owner, day);
      for (const entry of reporters) {
        try {
          entry.assertCurrent();
        } catch {
          continue;
        }
        entry.reporter.notify(owner, day);
      }
    },
  });

  function groupReporter(input: HostGroupUsageReporterDeps): ProviderGroupUsageReporter {
    const view = party.reporter();
    const reporter = createProviderGroupUsageReporter({
      ...input,
      owners: () => view.owners(),
      rows: (owner, sinceDay) => view.rows(owner, sinceDay),
      async send(owner, report) {
        view.assertCurrent();
        await input.send(owner, report, view.assertCurrent);
      },
    });
    const entry = { assertCurrent: view.assertCurrent, reporter };
    reporters.add(entry);
    return {
      notify: (owner, day) => reporter.notify(owner, day),
      dispose() {
        reporters.delete(entry);
        reporter.dispose();
      },
    };
  }

  function session(admit?: Check) {
    const recorder = party.recorder(admit);
    const pending = new Set<Promise<unknown>>();
    const track = (work: Promise<unknown>) => {
      const settled = work.catch(error => deps.recordFailed(error)).finally(() => pending.delete(settled));
      pending.add(settled);
    };
    return {
      record(target: Session, event: AgentEvent) {
        recordSessionProviderPartyUsage({
          providerOf: sessionId => deps.session.providerOf(sessionId),
          bindingOf: sessionId => deps.session.bindingOf(sessionId),
          selfDeviceId: () => deps.selfDeviceId(),
          record: usage => track(recorder.local(usage)),
          recordForGroup: usage => track(recorder.group(usage)),
        }, target, event);
      },
      observeUnbilled: (target: Session, event: AgentEvent) => observeUnbilledProviderPartyUsage(target, event),
      settled: async () => { await Promise.all([...pending]); },
    };
  }

  const usageStore = () => deps.usage.views.usageStore();
  const inputs = deps.policy;
  const policy = inputs && createSharePolicyInputs({
    ...inputs,
    partyUsage: () => party.views.current(),
    memberUsage: usageStore,
  });

  return {
    party,
    session,
    groupReporter,
    ownerState: { partyUsage: () => party.views.partyUsage() },
    insights: () => ({ usage: usageStore(), partyUsage: party.views.partyUsage() }),
    ...(inputs && policy ? {
      policy: { policy: policy.policy, execution: policy.execution, quota: { quota: createHostShareQuotaInputs(inputs) } },
    } : {}),
  };
}

export type HostShareAttribution = ReturnType<typeof createHostShareAttribution>;
