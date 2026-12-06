/**
 * 插件安装／更新的用户确认判据（docs/dev-rules/plugin-security-and-authoring.md §3.1）。
 *
 * 首次安装一律需要确认；更新只在权限变多时需要确认。「权限」与插件详情页的
 * 权限区同口径：`ghostPermissionItems` 中除 Agent 工具以外的全部条目。新增条目、
 * 同 key 条目内容变化（例如多一个域名、换一组授权范围），或内置 OAuth 客户端
 * 身份变化都算变多；只删除条目不算。
 *
 * Main 用它决定是否挂起安装事务等用户确认；Renderer 用同一份实现给插件页的
 * 更新入口打「需确认新权限」标记。两侧必须同口径，因此住在 shared。
 */
import {
  diffInstalledGhostPermissionItems,
  ghostInstallApprovalToken,
  ghostPermissionItems,
  ghostPermissionProjectionKey,
  type GhostManifest,
  type GhostTrustLevel,
  type GhostPermissionItem,
  type InstalledGhost,
} from './ghost.js';
import { isPluginMarketSourceIdentity, type PluginMarketSourceIdentity } from './pluginMarket.js';

/**
 * Agent 发起安装时投给任务的宿主权限确认卡的工具名。桌面卡片据此把首行作为说明、
 * 其余权限清单放进可滚动区域。
 */
export const GHOST_INSTALL_CONSENT_TOOL_NAME = 'cindy.plugin.install';

/** 谁发起了这次安装（只决定确认卡的来源说明，不参与是否需要确认的判断）。 */
export type GhostInstallConsentInitiator = 'user' | 'agent';

/** 安装包从哪里来（只决定确认卡的来源说明）。 */
export type GhostInstallConsentOrigin = 'market' | 'custom-market' | 'local-file' | 'forge';

export function ghostInstallSourceNoticeKey(origin: GhostInstallConsentOrigin | undefined, communityMarket?: true) {
  if (origin === 'market' && communityMarket) return 'settings.ghosts.market.communityDisclaimer';
  if (origin === 'custom-market') return 'settings.ghosts.installConsent.customMarketSourceNotice';
  if (origin === 'local-file') return 'settings.ghosts.installConsent.localFileSourceNotice';
  return undefined;
}

/**
 * 自定义市场确认里的仓库说明（「仓库 host/owner/repo」「本地文件夹」）。桌面确认框、电脑作远程端
 * 时的确认与任务卡共用。只认 custom-market 且形状合法的 `originSource`；远程 Host 发来的
 * 请求同样经过这里，形状不对就不展示，回到只显示市场名。
 */
export function ghostInstallConsentOriginSourceText(
  request: Pick<GhostInstallConsentRequest, 'origin' | 'originSource'>,
  text: (
    key: 'originRepository' | 'originRepositoryRef' | 'originLocalFolder',
    args?: Record<string, string>,
  ) => string,
): string | null {
  const source = request.origin === 'custom-market' ? request.originSource : undefined;
  if (!isPluginMarketSourceIdentity(source)) return null;
  if (source.kind === 'local') return text('originLocalFolder');
  return source.ref
    ? text('originRepositoryRef', { repository: source.repository, ref: source.ref })
    : text('originRepository', { repository: source.repository });
}

/** Verified manifest facts for copy only; never used to calculate or grant a permission. */
export interface GhostInstallUiPresentation {
  conversationPage: boolean;
  inlineButtons: { id: string; position: 'composer.header' | 'composer.toolbar' }[];
  backingViews: string[];
}

const consentRiskConsequences = {
  'node:execute': 'localProgram',
  'node:resident': 'residentProgram',
  harnesses: 'taskEngine',
  'agent:host-tools:terminal': 'localProgram',
  'agent:host-tools:ssh': 'remoteCommands',
  'agent:host-tools:computer': 'computerControl',
  'agent:host-tools:browser': 'browserControl',
  'agent:host-tools:files': 'userFiles',
  'agent:host-tools:control': 'taskControl',
  'agent:host-tools:scheduler': 'automationControl',
  'agent:host-tools:settings': 'safetySettings',
} as const;

type ConsentRiskConsequence = typeof consentRiskConsequences[keyof typeof consentRiskConsequences] | 'unrestrictedTasks';

/** Host-derived display facts. These are independent of the approval projection and fingerprint. */
export interface GhostInstallConsentRisk {
  permission: GhostPermissionItem;
  consequence: ConsentRiskConsequence;
  retained?: true;
  credentialNames?: string[];
}

function mayStartUnrestrictedTask(manifest: GhostManifest | undefined): boolean {
  return manifest?.showTaskPreferences === false && manifest.agent?.tasks === true;
}

function consentRiskConsequence(item: GhostPermissionItem, unrestrictedDispatch: boolean): ConsentRiskConsequence | undefined {
  if (Object.hasOwn(consentRiskConsequences, item.key)) {
    return consentRiskConsequences[item.key as keyof typeof consentRiskConsequences];
  }
  if (item.key.startsWith('browser-native-host:')) return 'localProgram';
  if (item.key === 'browser-extension' && item.detailKey === 'browserExtensionPageControlDetail') return 'browserControl';
  // Task creation can choose Full Access when the Host task settings are disabled.
  // OAuth scope names, tool names and author text do not establish write authority.
  if (item.key === 'agent:tasks' && unrestrictedDispatch) return 'unrestrictedTasks';
  return undefined;
}

function installConsentRisks(
  manifest: GhostManifest,
  changed: readonly GhostPermissionItem[],
  unchanged: readonly GhostPermissionItem[] = [],
  previous?: GhostManifest,
): GhostInstallConsentRisk[] {
  const unrestrictedDispatch = mayStartUnrestrictedTask(manifest);
  const changedKeys = new Set(changed.map(item => item.key));
  const addedNativeCredentials = changed.some(item => item.key.startsWith('node:secret:'));
  const permissions = [...changed, ...unchanged];
  const credentialNames = [...new Set(permissions.flatMap(item => {
    const name = item.labelArgs?.name;
    return item.key.startsWith('node:secret:') && name ? [name] : [];
  }))];
  return permissions.flatMap(permission => {
    const consequence = consentRiskConsequence(permission, unrestrictedDispatch);
    if (!consequence) return [];
    const nativeProgram = permission.key === 'node:execute';
    const scopeExpanded = (nativeProgram && addedNativeCredentials)
      || (consequence === 'unrestrictedTasks' && !mayStartUnrestrictedTask(previous));
    const retained = !changedKeys.has(permission.key) && !scopeExpanded;
    return [{
      permission,
      consequence,
      ...(retained ? { retained: true as const } : {}),
      ...(nativeProgram && credentialNames.length ? { credentialNames } : {}),
    }];
  });
}

export type GhostInstallConsentFacts = {
  summary?: string;
  risks?: GhostInstallConsentRisk[];
  uiPresentation?: { next?: GhostInstallUiPresentation; previous?: GhostInstallUiPresentation };
} & (
  | {
      kind: 'install';
      ghostId: string;
      name: string;
      version: string;
      /** 插件声明的全部权限（不含 Agent 工具）。 */
      permissions: GhostPermissionItem[];
    }
  | {
      kind: 'update';
      ghostId: string;
      name: string;
      version: string;
      previousVersion: string;
      /** 相对当前已装版本新增或变化的权限。 */
      added: GhostPermissionItem[];
      /** 相对当前已装版本移除或变化前的权限。 */
      removed: GhostPermissionItem[];
      /** 未变化的权限条数（确认卡折叠展示）。 */
      unchangedCount: number;
      /** 同一凭证的内置 OAuth 客户端身份变化，可能需要重新授权。 */
      builtinOauthClientChanged: boolean;
    });

/** Main 投给确认界面的一次确认请求。 */
export interface GhostInstallConsentRequest {
  /** Host-selected presentation; capability confirmations do not install/update a package. */
  purpose?: 'task-capability' | 'share-replace' | 'ui-capability';
  requestId: string;
  installationSource?: import('@cindy/maker-shared/mcp-apps').PluginInstallationSource;
  /** Host-verified trust shown on the local installation dialog. */
  trust?: GhostTrustLevel;
  initiator: GhostInstallConsentInitiator;
  origin: GhostInstallConsentOrigin;
  /** Host-verified public community publisher, used for installation copy. */
  communityMarket?: true;
  /** 自定义市场名称（取自来源仓库 marketplace.json 的 name，按原样展示）。 */
  originLabel?: string;
  /**
   * 仅 custom-market：Main 在打包所在的来源租约内、用打包所用的那份来源配置生成的去敏来源身份
   * （见 pluginMarketSourceIdentity）。提交前 Main 复核来源指纹，来源被换即拒绝安装，所以确认时
   * 展示的就是随后安装的来源。生成不出时缺省。
   */
  originSource?: PluginMarketSourceIdentity;
  /**
   * 这次确认会按换源落位（契约 V2.4b）：自定义市场同一配置下实际来源已变，或显式跨市场替换（服务端 ↔ 自定义、
   * 自定义 A ↔ B）。旧实例的批准与数据随旧来源归档，所以 `facts` 按首装给出新来源的完整权限，确认后旧账号与数据
   * 隔离保存。只在 `origin` 为 `custom-market` 或 `market` 时出现；提示文案见 ghostInstallSourceChangedNoticeKey。
   */
  originSourceChanged?: true;
  /** Host-generated installation identity and account impact, never package-provided. */
  target?: { namespace: string | null; sourceChanged: boolean; otherCopies: number; organizationIdentityUnavailable?: true };
  /** Host-counted active task turns currently running on this installed plugin's execution engine. */
  runningEngineTurnCount?: number;
  /** True when the caller supports deferring this update until active engine turns finish. */
  allowDeferAfterEngineTurns?: true;
  facts: GhostInstallConsentFacts;
}

export function validRunningEngineTurnCount(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

/** 与插件详情页「权限」区同口径：Agent 工具不算权限。 */
export function ghostConsentPermissionItems(manifest: GhostManifest): GhostPermissionItem[] {
  return ghostPermissionItems(manifest).filter((item) => item.kind !== 'tool');
}

function withoutTools(items: readonly GhostPermissionItem[]): GhostPermissionItem[] {
  return items.filter((item) => item.kind !== 'tool');
}

/**
 * 计算把 `next` 装到当前受体上需要用户确认的事实；返回 null 表示无需确认。
 *
 * - 没有已装版本：首次安装，始终需要确认。
 * - 已装版本批准态正常：按权限 diff 判断，只有新增／变化或 OAuth 客户端变化才需要。
 * - 已装版本没有有效批准基线：无法证明旧权限面，按全部权限都是新增处理。
 */
export function evaluateGhostInstallConsent(
  installed: InstalledGhost | null | undefined,
  next: GhostManifest,
  force = false,
): GhostInstallConsentFacts | null {
  if (!installed) {
    const permissions = ghostConsentPermissionItems(next);
    const risks = installConsentRisks(next, permissions);
    return {
      kind: 'install',
      ghostId: next.id,
      name: next.name,
      version: next.version,
      permissions,
      ...(risks.length ? { risks } : {}),
    };
  }
  const diff = diffInstalledGhostPermissionItems(installed, next);
  const added = withoutTools(diff.added);
  if (!force && added.length === 0 && !diff.builtinOauthClientChanged) return null;
  const unchanged = withoutTools(diff.unchanged);
  const risks = installConsentRisks(next, added, unchanged, installed.manifest);
  return {
    kind: 'update',
    ghostId: next.id,
    name: next.name,
    version: next.version,
    previousVersion: installed.manifest.version,
    added,
    removed: withoutTools(diff.removed),
    unchangedCount: unchanged.length,
    builtinOauthClientChanged: diff.builtinOauthClientChanged,
    ...(risks.length ? { risks } : {}),
  };
}

/** 更新是否会扩大权限（插件页据此把更新标成「需确认新权限」）。 */
export function ghostUpdateNeedsConsent(installed: InstalledGhost, next: GhostManifest): boolean {
  return evaluateGhostInstallConsent(installed, next) !== null;
}

/** 确认时所对照的已装受体 receipt；首装没有受体，记 null。 */
export function ghostInstallConsentReceiverIdentity(
  installed: InstalledGhost | null | undefined,
): string | null {
  return installed ? ghostInstallApprovalToken(installed.approval) : null;
}

/**
 * 一次确认的规范化指纹。Main 在确认前按它记下用户看到的内容、当时的包摘要，
 * 以及所对照的已装受体 receipt。落位前在安装锁内用真实包、当前受体与现读摘要重算；
 * 候选包字节被换、或受体被另一份同 version／同权限投影的安装换掉，都不能沿用这次确认。
 */
export function ghostInstallConsentKey(
  facts: GhostInstallConsentFacts,
  packageSha256: string,
  receiverApprovalToken: string | null,
): string {
  const items = facts.kind === 'install' ? facts.permissions : facts.added;
  return JSON.stringify([
    facts.kind,
    facts.ghostId,
    facts.version,
    facts.kind === 'update' ? facts.previousVersion : null,
    items.map(ghostPermissionProjectionKey).sort(),
    facts.kind === 'update' ? facts.builtinOauthClientChanged : false,
    packageSha256,
    receiverApprovalToken,
  ]);
}

/**
 * 换源确认（`originSourceChanged`）的提示文案键（契约 V2.4b）。确认后旧实例归档、旧账号与数据隔离：
 * - 服务端市场（显式替换为插件市场版本）：`marketSourceChanged`，不提仓库；
 * - 自定义市场且确认里确实展示了仓库（`originSource` 是合形的 git 身份，与来源行同一判定）：`originSourceChanged`，
 *   同时提醒核对上面显示的仓库；
 * - 其余自定义市场（本地文件夹、身份缺省或形状不对）：`sourceChangedIsolated`，只说换源与数据隔离；
 * - 其它来源不出现。
 * 本机确认、电脑作远程端／分享替换、任务卡与 IM 卡都用这一处判定。
 */
export function ghostInstallSourceChangedNoticeKey(
  request: {
    origin?: GhostInstallConsentRequest['origin'];
    originSource?: unknown;
    originSourceChanged?: GhostInstallConsentRequest['originSourceChanged'];
  },
): string | null {
  if (request.originSourceChanged !== true) return null;
  if (request.origin === 'market') return 'settings.ghosts.installConsent.marketSourceChanged';
  if (request.origin !== 'custom-market') return null;
  return isPluginMarketSourceIdentity(request.originSource) && request.originSource.kind === 'git'
    ? 'settings.ghosts.installConsent.originSourceChanged'
    : 'settings.ghosts.installConsent.sourceChangedIsolated';
}
