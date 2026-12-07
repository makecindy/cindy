/**
 * 插件安装／更新的用户确认（docs/dev-rules/plugin-security-and-authoring.md §3.1）。
 *
 * 两段式，缺一不可：
 * 1. `obtainGhostInstallConsent` 在任何安装锁之外按策略求得确认——弹窗可能等几分钟，
 *    不能卡住其它插件的安装、卸载或自动更新；
 * 2. `assertGhostInstallConsent` 在安装锁内、落位前，用真实包、当前受体与确认前
 *    钉住的包摘要重算一次。确认后权限面、已装版本或包字节变了，就不能沿用这次确认。
 *
 * 每条安装路径都必须显式交出一个策略：用户或 Agent 发起的安装走 `prompt`，后台自动
 * 更新走 `automatic`（需要确认就跳过，不替用户点头），只有服务端默认安装走 `exempt`。
 */
import { getPluginHostUi, getPluginToolUi, isInlineComposerAction, pluginHasToolUi } from '@cindy/plugin-protocol';
import {
  declaredAutoApproveTools,
  declaredGhostCindyModelActions,
  type GhostCindyModelsAction,
  declaredGhostControlPoints,
  declaredGhostHarnesses,
  GHOST_CONTROL_POINTS,
  type GhostControlPointId,
  type GhostManifest,
  type InstalledGhost,
} from '../../shared/ghost.js';
import type { PluginTaskCapability } from './taskCapability.js';
import {
  evaluateGhostInstallConsent,
  ghostInstallConsentKey,
  ghostInstallConsentReceiverIdentity,
  type GhostInstallConsentFacts,
  type GhostInstallConsentInitiator,
  type GhostInstallConsentOrigin,
  type GhostInstallConsentRequest,
  type GhostInstallUiPresentation,
} from '../../shared/ghostInstallConsent.js';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { countRunningPluginEngineTurns } from './pluginHarnesses.js';

export type GhostInstallConsentOutcome = boolean | 'defer';

/** 向用户展示确认并等待回答；true = 用户确认安装。 */
export type GhostInstallConsentPrompt = ((
  request: Omit<GhostInstallConsentRequest, 'requestId'>,
) => Promise<boolean>) & {
  /** Main-owned negotiation: legacy remote controllers cannot approve page capabilities. */
  uiCapabilityApproval?: boolean;
  /** Optional desktop prompt supporting 'defer' when allowDeferAfterEngineTurns is enabled. */
  requestOutcome?: (
    request: Omit<GhostInstallConsentRequest, 'requestId'>,
  ) => Promise<GhostInstallConsentOutcome>;
};

export type GhostInstallConsentPolicy =
  | {
      mode: 'prompt';
      prompt: GhostInstallConsentPrompt;
      initiator: GhostInstallConsentInitiator;
      origin: GhostInstallConsentOrigin;
      communityMarket?: GhostInstallConsentRequest['communityMarket'];
      originLabel?: string;
      /** 仅 custom-market 生效；必须由打包所用的那份来源配置生成（见 PluginMarketService.customInstall）。 */
      originSource?: GhostInstallConsentRequest['originSource'];
      originSourceChanged?: GhostInstallConsentRequest['originSourceChanged'];
      /**
       * 换源（契约 V2.4b）：旧实例的批准随旧来源归档、不继承。按首装计事实——确认展示新来源的完整权限，
       * 锁内复核与新 receipt 的各项授予用同一份事实；确认键仍绑定实际的受体实例。
       */
      freshGrant?: boolean;
      trust?: GhostInstallConsentRequest['trust'];
      target?: GhostInstallConsentRequest['target'];
      force?: boolean;
      /**
       * Host-measured active task turns running on the installed plugin's execution engine.
       * When omitted on an update, Main reads the live count from `countRunningPluginEngineTurns`.
       */
      runningEngineTurnCount?: number;
      /** Caller supports scheduling this update to run automatically once active engine turns finish. */
      allowDeferAfterEngineTurns?: true;
    }
  /** 后台自动更新：不能弹窗，需要确认时抛 `GhostInstallConsentRequiredError`。 */
  | { mode: 'automatic' }
  /** 服务端默认安装的插件：首装与后续更新都由下发方决定，不向用户确认。 */
  | { mode: 'exempt'; reason: 'server-default-install' };

/** 求得的确认结论；随安装请求一路交到安装锁内复核。 */
export type GhostInstallConsentDecision =
  | { mode: 'confirmed'; key: string; forced?: true; uiCapabilityUnsupported?: true; freshGrant?: true; confirmedEngineTurnCount?: number; deferAfterEngineTurns?: true }
  /** 求确认时判定无需确认；落位前必须仍然无需确认。 */
  | { mode: 'unprompted' }
  | { mode: 'exempt'; reason: 'server-default-install' };

const pendingPromptAborts = new Set<AbortController>();

/** 事实的基线：换源确认（freshGrant）按首装计，旧批准不继承；其余相对已装实例计。 */
function consentBaseline(
  decision: GhostInstallConsentDecision,
  installed: InstalledGhost | null | undefined,
): InstalledGhost | null | undefined {
  return decision.mode === 'confirmed' && decision.freshGrant ? null : installed;
}

/** Follow the control-point consent path: unknown declarations never become grants on upgrade. */
export function confirmedCindyModelActions(decision: GhostInstallConsentDecision, installed: InstalledGhost | null | undefined, next: GhostManifest): GhostCindyModelsAction[] {
  const declared = declaredGhostCindyModelActions(next);
  if (decision.mode === 'exempt') return declared;
  if (decision.mode !== 'confirmed') return [];
  const facts = evaluateGhostInstallConsent(consentBaseline(decision, installed), next);
  const shown = facts?.kind === 'install' ? facts.permissions : facts?.added;
  return declared.filter(action => shown?.some(item => item.key === `cindy:models.${action}`));
}
/** Use only after assertGhostInstallConsent binds the confirmed facts to this package/receiver. */
export function confirmedTaskCapability(
  decision: GhostInstallConsentDecision,
  installed: InstalledGhost | null | undefined,
  next: GhostManifest,
  capability: PluginTaskCapability = 'tasks',
): true | undefined {
  if (decision.mode !== 'confirmed') return undefined;
  const facts = evaluateGhostInstallConsent(consentBaseline(decision, installed), next);
  const shown = facts?.kind === 'install' ? facts.permissions : facts?.added;
  return shown?.some(item => item.key === `agent:${capability}`) ? true : undefined;
}

/**
 * 本次确认里用户看到过的控制节点。服务端默认安装(exempt)与随包种子一样由发行方
 * 负责，视为已批准声明的全部节点；未确认/无需确认时返回空，已批准节点由 update 延续。
 */
export function confirmedControlPoints(
  decision: GhostInstallConsentDecision,
  installed: InstalledGhost | null | undefined,
  next: GhostManifest,
): GhostControlPointId[] {
  const declared = declaredGhostControlPoints(next);
  if (decision.mode === 'exempt') return declared;
  if (decision.mode !== 'confirmed') return [];
  const facts = evaluateGhostInstallConsent(consentBaseline(decision, installed), next);
  const shown = new Set((facts?.kind === 'install' ? facts.permissions : facts?.added ?? []).map(item => item.key));
  return declared.filter(point => shown.has(GHOST_CONTROL_POINTS[point].permissionKey));
}

/**
 * 本次确认里用户看到过的任务执行引擎。确认卡显示了 `harnesses` 权限行即批准当前声明的
 * 全部引擎；服务端默认安装(exempt)由下发方负责，视为已批准；未确认/无需确认时返回空，
 * 已批准项由 update 延续(按新 manifest 过滤)。
 */
export function confirmedHarnesses(
  decision: GhostInstallConsentDecision,
  installed: InstalledGhost | null | undefined,
  next: GhostManifest,
): string[] {
  const declared = declaredGhostHarnesses(next).map((harness) => harness.id);
  if (decision.mode === 'exempt') return declared;
  if (decision.mode !== 'confirmed') return [];
  const facts = evaluateGhostInstallConsent(consentBaseline(decision, installed), next);
  const shown = facts?.kind === 'install' ? facts.permissions : facts?.added;
  return shown?.some(item => item.key === 'harnesses') ? declared : [];
}

/**
 * 默认生效的同意。这一项与执行引擎不同口径：它让插件读取、改写本机**所有**任务的模型请求，
 * 只能由用户本人在安装／更新确认里同意，服务端默认安装与随包种子不代批（其余控制节点仍按
 * 发行方声明视为已批准）。未确认时为 false，已同意的由更新延续。
 */
export function confirmedRuntimeDefaultOn(
  decision: GhostInstallConsentDecision,
  installed: InstalledGhost | null | undefined,
  next: GhostManifest,
): boolean {
  if (next.subscribe?.defaultOn !== true) return false;
  if (decision.mode !== 'confirmed') return false;
  // 与确认页底同一条：换源（freshGrant）按首装计，否则默认生效会被当成旧权限而漏发。
  const facts = evaluateGhostInstallConsent(consentBaseline(decision, installed), next);
  const shown = facts?.kind === 'install' ? facts.permissions : facts?.added;
  return shown?.some(item => item.key === 'runtime-default-on') ?? false;
}

/** Approved extensions shown in the install or update confirmation. */
export function confirmedFileOpenerExtensions(
  decision: GhostInstallConsentDecision,
  installed: InstalledGhost | null | undefined,
  next: GhostManifest,
): string[] {
  const declared = next.fileOpener?.extensions ?? [];
  if (decision.mode === 'exempt') return declared;
  if (decision.mode !== 'confirmed') return [];
  const facts = evaluateGhostInstallConsent(consentBaseline(decision, installed), next);
  const shown = facts?.kind === 'install' ? facts.permissions : facts?.added;
  return shown?.some(item => item.key === 'file-opener') ? declared : [];
}

/** Approved sidebar preview view (`fileOpener.view`) shown in the install or update confirmation. */
export function confirmedFileOpenerView(
  decision: GhostInstallConsentDecision,
  installed: InstalledGhost | null | undefined,
  next: GhostManifest,
): string | undefined {
  const declared = next.fileOpener?.view;
  if (!declared) return undefined;
  if (decision.mode === 'exempt') return declared;
  if (decision.mode !== 'confirmed') return undefined;
  const facts = evaluateGhostInstallConsent(consentBaseline(decision, installed), next);
  const shown = facts?.kind === 'install' ? facts.permissions : facts?.added;
  return shown?.some(item => item.key === 'file-opener') ? declared : undefined;
}

/**
 * 本次确认里用户看到过的免确认工具(`tools[].approval: "auto"`)。口径同控制节点：
 * 服务端默认安装(exempt)视为已批准全部声明；未确认/无需确认时返回空，已批准项由 update 延续。
 */
export function confirmedAutoTools(
  decision: GhostInstallConsentDecision,
  installed: InstalledGhost | null | undefined,
  next: GhostManifest,
): string[] {
  const declared = declaredAutoApproveTools(next);
  if (decision.mode === 'exempt') return declared;
  if (decision.mode !== 'confirmed') return [];
  const facts = evaluateGhostInstallConsent(consentBaseline(decision, installed), next);
  const shown = new Set((facts?.kind === 'install' ? facts.permissions : facts?.added ?? []).map(item => item.key));
  return declared.filter(tool => shown.has(`tool-auto:${tool}`));
}

/**
 * 登记一次等待中的确认，账号边界时由 `abortAllGhostInstallConsentPrompts` 一并取消。
 * 确认不得占用 owner 租约；取消是为了让等待中的安装调用尽快按用户取消收口。
 * 返回的函数在确认结束后注销。
 */
export function trackGhostInstallConsentPrompt(controller: AbortController): () => void {
  pendingPromptAborts.add(controller);
  return () => {
    pendingPromptAborts.delete(controller);
  };
}

export function abortAllGhostInstallConsentPrompts(): void {
  for (const controller of Array.from(pendingPromptAborts)) controller.abort();
  pendingPromptAborts.clear();
}

/** 后台路径遇到需要用户确认的安装／更新。调用方据此跳过，而不是记为失败。 */
export class GhostInstallConsentRequiredError extends Error {
  readonly code = 'PRECONDITION_FAILED' as const;

  constructor(readonly facts: GhostInstallConsentFacts) {
    super(
      facts.kind === 'install'
        ? 'Plugin installation requires user confirmation'
        : 'Plugin update adds permissions and requires user confirmation',
    );
    this.name = 'GhostInstallConsentRequiredError';
  }
}

export function isGhostInstallConsentRequiredError(
  error: unknown,
): error is GhostInstallConsentRequiredError {
  return error instanceof GhostInstallConsentRequiredError;
}

function describeConsentUi(manifest: GhostManifest | undefined): GhostInstallUiPresentation | undefined {
  if (!manifest) return;
  const ui = getPluginToolUi(manifest);
  const host = getPluginHostUi(manifest);
  if (!ui && !host) return;
  const contributions = host?.contributions ?? [];
  const inline = contributions.filter(item => isInlineComposerAction(item, host?.views));
  const backingViews = (host?.views ?? []).filter(view =>
    inline.some(item => item.view === view.id) &&
    !contributions.some(item => item.view === view.id && !inline.includes(item)) &&
    !host?.commands?.some(command => command.view === view.id),
  ).map(view => view.id);
  const inlineButtons: GhostInstallUiPresentation['inlineButtons'] = [];
  for (const item of inline) {
    if (item.position === 'composer.header' || item.position === 'composer.toolbar')
      inlineButtons.push({ id: item.id, position: item.position });
  }
  return {
    conversationPage: !!ui && Object.values(ui.tools).some(tool =>
      Boolean(tool.resourceUri) && tool.visibility?.includes('model') !== false,
    ),
    inlineButtons,
    backingViews,
  };
}

/**
 * 按策略求得确认。`packageSha256` 必须是确认前已核验的那份包摘要；用户拒绝抛
 * `MUTATION_CANCELLED`；确认界面不可用时 fail closed 抛 `PRECONDITION_FAILED`；
 * 后台路径需要确认时抛 `GhostInstallConsentRequiredError`。
 */
export async function obtainGhostInstallConsent(
  policy: GhostInstallConsentPolicy,
  installed: InstalledGhost | null | undefined,
  manifest: GhostManifest,
  packageSha256: string,
): Promise<GhostInstallConsentDecision> {
  if (policy.mode === 'exempt') return { mode: 'exempt', reason: policy.reason };
  const rawRunningEngineTurnCount = policy.mode === 'prompt' && installed
    ? (policy.runningEngineTurnCount ?? countRunningPluginEngineTurns(installedGhostStoragePart(installed)))
    : 0;
  const runningEngineTurnCount = Number.isFinite(rawRunningEngineTurnCount) && rawRunningEngineTurnCount > 0
    ? Math.floor(rawRunningEngineTurnCount)
    : 0;
  const forced = policy.mode === 'prompt' && (policy.force === true || runningEngineTurnCount > 0);
  const localReplacement = policy.mode === 'prompt' && (policy.origin === 'local-file' || policy.origin === 'forge') &&
    policy.target?.sourceChanged === true;
  const freshGrant = policy.mode === 'prompt' && (policy.freshGrant === true || localReplacement);
  const facts = evaluateGhostInstallConsent(freshGrant ? null : installed, manifest, forced);
  if (!facts) return { mode: 'unprompted' };
  if (policy.mode === 'automatic') throw new GhostInstallConsentRequiredError(facts);
  const nextUi = describeConsentUi(manifest);
  const previousUi = describeConsentUi(installed?.manifest);
  // Keep the update/version and account-change context while asking for all new-source grants.
  const update = localReplacement && installed ? evaluateGhostInstallConsent(installed, manifest, true) : null;
  const displayed = update?.kind === 'update' && facts.kind === 'install'
    ? { ...update, added: facts.permissions, unchangedCount: 0, risks: facts.risks }
    : facts;
  const summary = (displayed.kind === 'install' ? manifest.description : manifest.releaseNotes)?.trim();
  const canDefer =
    policy.allowDeferAfterEngineTurns === true &&
    runningEngineTurnCount > 0 &&
    typeof policy.prompt.requestOutcome === 'function';
  let outcome: GhostInstallConsentOutcome;
  try {
    const requestPayload: Omit<GhostInstallConsentRequest, 'requestId'> = {
      initiator: policy.initiator,
      origin: policy.origin,
      ...(policy.communityMarket ? { communityMarket: policy.communityMarket } : {}),
      installationSource: policy.origin === 'custom-market' ? { kind: 'third-party' }
        : policy.origin === 'local-file' || policy.origin === 'forge' ? { kind: 'local' }
        : policy.target?.namespace && policy.target.namespace !== 'local' ? { kind: 'organization', namespace: policy.target.namespace }
        : { kind: policy.trust === 'cindy-official' ? 'official' : 'market' },
      ...(policy.trust ? { trust: policy.trust } : {}),
      ...(policy.originLabel ? { originLabel: policy.originLabel } : {}),
      ...(policy.origin === 'custom-market' && policy.originSource ? { originSource: policy.originSource } : {}),
      ...((policy.origin === 'custom-market' || policy.origin === 'market') && policy.originSourceChanged
        ? { originSourceChanged: true as const } : {}),
      ...(policy.target ? { target: { ...policy.target, ...(policy.target.namespace === 'local' && manifest.network?.secrets?.some(secret => secret.source === 'oidc-token') ? { organizationIdentityUnavailable: true as const } : {}) } } : {}),
      ...(runningEngineTurnCount > 0 ? { runningEngineTurnCount } : {}),
      ...(canDefer ? { allowDeferAfterEngineTurns: true as const } : {}),
      facts: {
        ...displayed,
        ...(summary ? { summary } : {}),
        ...(nextUi || previousUi ? { uiPresentation: { next: nextUi, previous: previousUi } } : {}),
      },
    };
    outcome = canDefer && policy.prompt.requestOutcome
      ? await policy.prompt.requestOutcome(requestPayload)
      : await policy.prompt(requestPayload);
  } catch {
    throwIpcError('PRECONDITION_FAILED', '当前无法显示插件安装确认，请稍后重试');
  }
  if (!outcome) {
    throwIpcError(
      'MUTATION_CANCELLED',
      displayed.kind === 'install' ? '用户取消了插件安装' : '用户取消了插件更新',
    );
  }
  const deferred = canDefer && outcome === 'defer';
  return {
    mode: 'confirmed',
    ...(policy.prompt.uiCapabilityApproval === false ? { uiCapabilityUnsupported: true as const } : {}),
    ...(forced ? { forced: true as const } : {}),
    ...(freshGrant ? { freshGrant: true as const } : {}),
    ...(deferred
      ? { deferAfterEngineTurns: true as const }
      : runningEngineTurnCount > 0
        ? { confirmedEngineTurnCount: runningEngineTurnCount }
        : {}),
    key: ghostInstallConsentKey(
      facts,
      packageSha256,
      ghostInstallConsentReceiverIdentity(installed),
    ),
  };
}

/**
 * 安装锁内、落位前的同步复核。`installedNow` 必须是锁内现读的已装插件，
 * `manifest` 与 `packageSha256` 必须来自即将落位的那份真实包。
 */
export function assertGhostInstallConsent(
  decision: GhostInstallConsentDecision,
  installedNow: InstalledGhost | null | undefined,
  manifest: GhostManifest,
  packageSha256: string,
): void {
  if (decision.mode === 'exempt') return;
  const facts = evaluateGhostInstallConsent(
    consentBaseline(decision, installedNow),
    manifest,
    decision.mode === 'confirmed' && decision.forced === true,
  );
  if (!facts) {
    // 只有原本判定无需确认的决策，才能在落位时仍然无需确认。用户确认过的更新
    // 若受体已被换成权限已覆盖候选包的版本，必须按过期拒绝，不能沿用这次确认。
    if (decision.mode === 'unprompted') return;
    throwIpcError('PRECONDITION_FAILED', '插件内容在确认后发生了变化，请重新安装');
  }
  if (
    decision.mode === 'confirmed' &&
    decision.key ===
      ghostInstallConsentKey(
        facts,
        packageSha256,
        ghostInstallConsentReceiverIdentity(installedNow),
      )
  ) {
    return;
  }
  if (decision.mode === 'unprompted') throw new GhostInstallConsentRequiredError(facts);
  throwIpcError('PRECONDITION_FAILED', '插件内容在确认后发生了变化，请重新安装');
}

export function assertGhostEngineInterruptionConsent(
  decision: GhostInstallConsentDecision,
  installed: InstalledGhost,
): void {
  if (decision.mode === 'exempt') return;
  const confirmedCount = decision.mode === 'confirmed' ? decision.confirmedEngineTurnCount ?? 0 : 0;
  if (countRunningPluginEngineTurns(installedGhostStoragePart(installed)) > confirmedCount) {
    throwIpcError('PRECONDITION_FAILED', '插件有未经确认的运行中任务，请重新发起更新并确认中断，或等任务结束后再更新');
  }
}

/** Main-confirmed facts or the verified server default-delivery policy grant pages. */
export function confirmedUiCapability(decision: GhostInstallConsentDecision, installed: InstalledGhost | null | undefined, next: GhostManifest): boolean | undefined {
  if (decision.mode === 'exempt' && decision.reason === 'server-default-install') {
    return pluginHasToolUi(next) ? true : undefined;
  }
  if (decision.mode !== 'confirmed') return undefined;
  const facts = evaluateGhostInstallConsent(consentBaseline(decision, installed), next);
  const shown = facts?.kind === 'install' ? facts.permissions : facts?.added;
  return shown?.some(item => item.key === 'ui:pages') ? decision.uiCapabilityUnsupported !== true : undefined;
}

/** Bind the commit options to the same package and receiver that were approved. */
export function verifyGhostPackageApproval(
  decision: GhostInstallConsentDecision,
  receiver: InstalledGhost | null | undefined,
  manifest: GhostManifest,
  packageSha256: string,
) {
  assertGhostInstallConsent(decision, receiver, manifest, packageSha256);
  return {
    expectedPackageSha256: packageSha256,
    taskCapabilityApproved: confirmedTaskCapability(decision, receiver, manifest),
    targetCapabilityApproved: confirmedTaskCapability(decision, receiver, manifest, 'targets'),
    uiCapabilityApproved: confirmedUiCapability(decision, receiver, manifest),
    delegationCapabilityApproved: confirmedTaskCapability(decision, receiver, manifest, 'delegation'),
    approvedControlPoints: confirmedControlPoints(decision, receiver, manifest),
    approvedAutoTools: confirmedAutoTools(decision, receiver, manifest),
    approvedCindyModelActions: confirmedCindyModelActions(decision, receiver, manifest),
    approvedHarnesses: confirmedHarnesses(decision, receiver, manifest),
    approvedRuntimeDefaultOn: confirmedRuntimeDefaultOn(decision, receiver, manifest),
    approvedFileOpenerExtensions: confirmedFileOpenerExtensions(decision, receiver, manifest),
    approvedFileOpenerView: confirmedFileOpenerView(decision, receiver, manifest),
    observeCapabilityApproved: confirmedTaskCapability(decision, receiver, manifest, 'observe'),
    companionsCapabilityApproved: confirmedTaskCapability(decision, receiver, manifest, 'companions'),
    checksCapabilityApproved: confirmedTaskCapability(decision, receiver, manifest, 'checks'),
  };
}
