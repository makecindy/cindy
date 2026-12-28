import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { analyticsConsentGranted, createAnalyticsPreferenceStore } from '../../../desktop/src/main/analyticsPreferenceStoreCore.js';
import {
  createPluginUsageReportingCore, type PluginUsageReporting, type PluginUsageReportingSource,
} from '../../../desktop/src/main/plugin-usage/reportingCore.js';

export const HOST_PLUGIN_USAGE_REPORTING_NOTES = {
  judgement: '属主、realm、组织、服务器根地址与目标解析直接用桌面抽出的 createPluginUsageReportingCore，两端同一份判定：任一项变了，请求每一跳前后的复核都会失败，旧属主的桶不会发到新属主名下。',
  account: '属主要求 Host 账号已登录且账号用户就是运行时属主；realm 取账号 realm，组织取账号用户的 orgId，令牌只用当前会话令牌，读不到就不发，不回退到别的令牌。',
  consent: '同意判定与桌面桶路径的 isAnalyticsAllowed 同一份：上报构建（打包版或 XDT_TAPDB_DEV=1）里，已同意隐私政策且开着数据分析。Host 每次准入都对 profile 下的 analytics-settings.json 做一次有界、不跟随符号链接的读取；读不到、超限、不是对象或校验不过一律按未同意。写入发布之前按盘上已发布的值算，与桌面桶路径一致。',
  revocation: '桌面在同意关闭的那一刻作废未发的桶。Host 不挂写入方的事件，而是把同意文件的身份（设备、inode、大小、mtime、ctime）放进上报准入的 scope：文件只要被改写过，下一次准入和发送每一跳前后的复核都会看到 scope 变了，未发的桶作废、在途请求中止。所以关了再开，关之前的桶也不会发出去。代价是同一文件里别的字段改写时也会丢掉最多十分钟的桶：只会少报，不会多报。每次准入只读一遍同意文件：放进 scope 的就是刚才判定同意时读到的那个身份。',
  operations: '不提供 installationPermission，所以 Host 只有十分钟用量桶，没有安装与启用事件；那部分另开一包。',
} as const;

export interface HostPluginUsageAccount {
  authenticated: boolean;
  userId: string | null;
  realm: string | null;
  organizationId: string | null;
  token: string | null;
}

export interface HostPluginUsageReportingPorts {
  api: PluginUsageReportingSource['api'];
  serverRoot(): string;
  account(): HostPluginUsageAccount;
  consent(): string | null;
}

const silent: Parameters<typeof createAnalyticsPreferenceStore>[1] = { info() {}, warn() {} };

export function createHostAnalyticsConsent(profileDir: string, reportingBuild: () => boolean): () => string | null {
  const file = join(profileDir, 'analytics-settings.json');
  const store = createAnalyticsPreferenceStore(() => file, silent);
  const identity = () => {
    const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    return stat ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') : null;
  };
  return () => {
    try {
      if (!reportingBuild()) return null;
      const before = identity();
      const settings = store.inspect();
      if (settings.status !== 'ready' || !analyticsConsentGranted(settings.value)) return null;
      return before !== null && identity() === before ? before : null;
    } catch {
      return null;
    }
  };
}

export function createHostPluginUsageReporting(ownerId: string, ports: HostPluginUsageReportingPorts): PluginUsageReporting {
  let consent: string | null = null;
  const core = createPluginUsageReportingCore({
    ownerId,
    api: ports.api,
    serverRoot: ports.serverRoot,
    isOwner: () => {
      const account = ports.account();
      return account.authenticated && Boolean(ownerId) && account.userId === ownerId;
    },
    analyticsAllowed: () => (consent = ports.consent()) !== null,
    realm: () => ports.account().realm,
    organizationId: () => ports.account().organizationId,
    accessToken: () => ports.account().token,
  });
  return {
    ...core,
    scope() {
      const scope = core.scope();
      return scope === null || consent === null ? null : JSON.stringify([scope, consent]);
    },
  };
}
