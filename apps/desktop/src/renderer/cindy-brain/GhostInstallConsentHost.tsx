import { pluginSourceWarningKey } from '@cindy/maker-shared/mcp-apps';
import { ChevronDown } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { isDataOwnerPushStampCurrent } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { PluginPermissionList, usePluginConsentPermissionFacts, type PluginPermissionFact } from '@/features/plugin/PluginPermissionList';
import { permissionItemIcon } from '@/features/plugin/lib/permissionItemIcon';
import { pageBrowserFeatureLines, pageBrowserFeatureSummary, pluginIdentitySourceFromInstallation, type PluginIdentitySource } from '../../shared/ghostPermissionDetail';
import type { GhostPermissionItem } from '../../shared/ghost';
import {
  ghostInstallConsentOriginSourceText,
  ghostInstallSourceChangedNoticeKey,
  ghostInstallSourceNoticeKey,
  validRunningEngineTurnCount,
  type GhostInstallConsentFacts,
  type GhostInstallConsentRequest,
  type GhostInstallConsentRisk,
  type GhostInstallUiPresentation,
} from '../../shared/ghostInstallConsent';

export { validRunningEngineTurnCount } from '../../shared/ghostInstallConsent';

type Translate = ReturnType<typeof useTranslation>['t'];

export const GHOST_INSTALL_CONSENT_TEXT_CLASS = '[overflow-wrap:anywhere]';

export function ghostInstallConsentSourceLabel(
  t: Translate,
  request: Pick<GhostInstallConsentRequest, 'initiator' | 'origin' | 'originLabel' | 'originSource'>,
): string {
  const market =
    request.origin === 'market'
      ? t('settings.ghosts.installConsent.originMarket')
      : request.origin === 'custom-market'
        ? request.originLabel
          ? t('settings.ghosts.installConsent.originCustomMarket', { name: request.originLabel })
          : t('settings.ghosts.installConsent.originCustomMarketUnnamed')
        : request.origin === 'local-file'
          ? t('settings.ghosts.installConsent.originLocalFile')
          : t('settings.ghosts.installConsent.originForge');
  const repository = ghostInstallConsentOriginSourceText(request, (key, args) => t(`settings.ghosts.installConsent.${key}`, args));
  const origin = repository ? `${market} · ${repository}` : market;
  return request.initiator === 'agent'
    ? t('settings.ghosts.installConsent.initiatedByAgent', { origin })
    : origin;
}

const consentPermissionGroups = ['deviceAndFiles', 'accountsAndNetwork', 'tasksAndModels', 'codeAndBackground', 'interfaceAndNotifications'] as const;
type ConsentPermissionGroup = typeof consentPermissionGroups[number];

const consentPermissionGroupByKind = {
  cindy: 'tasksAndModels', agent: 'tasksAndModels', subscribe: 'tasksAndModels', skill: 'tasksAndModels',
  network: 'accountsAndNetwork', preview: 'accountsAndNetwork',
  fs: 'deviceAndFiles', library: 'deviceAndFiles', deviceSync: 'deviceAndFiles', pick: 'deviceAndFiles',
  workspace: 'deviceAndFiles', 'session-context': 'deviceAndFiles', 'file-opener': 'deviceAndFiles',
  'live-screen': 'deviceAndFiles', 'browser-extension': 'deviceAndFiles',
  code: 'codeAndBackground', node: 'codeAndBackground',
  tool: 'interfaceAndNotifications', command: 'interfaceAndNotifications', panel: 'interfaceAndNotifications',
  'main-view': 'interfaceAndNotifications', 'task-view': 'interfaceAndNotifications', card: 'interfaceAndNotifications',
  notify: 'interfaceAndNotifications', confirm: 'interfaceAndNotifications',
} satisfies Record<GhostPermissionItem['kind'], ConsentPermissionGroup>;

const riskDisplayPriority: Partial<Record<GhostInstallConsentRisk['consequence'], number>> = {
  localProgram: 0,
  unrestrictedTasks: 1,
  taskControl: 2,
  safetySettings: 3,
};

function ConsentSection({ title, items, ui, showCount, change, fullSubjectDetails, identitySource }: {
  title: string;
  items: readonly GhostPermissionItem[];
  ui?: GhostInstallUiPresentation;
  showCount?: boolean;
  change?: 'added' | 'removed';
  fullSubjectDetails?: boolean;
  identitySource?: PluginIdentitySource;
}) {
  const { t } = useTranslation();
  const displayFacts = usePluginConsentPermissionFacts(items, ui, fullSubjectDetails ? 'capability' : 'details', identitySource);
  const groups = new Map<ConsentPermissionGroup, typeof displayFacts>();
  const byKey = new Map(items.map(item => [item.key, item.kind]));
  for (const fact of displayFacts) {
    const kind = byKey.get(fact.key);
    const group = kind ? consentPermissionGroupByKind[kind] : 'interfaceAndNotifications';
    const list = groups.get(group);
    if (list) list.push(fact);
    else groups.set(group, [fact]);
  }
  const orderedGroups = consentPermissionGroups.filter(group => groups.has(group));
  orderedGroups.sort((a, b) => Number(groups.get(b)?.some(item => item.highRisk)) - Number(groups.get(a)?.some(item => item.highRisk)));
  return (
    <section className="mt-4 first:mt-0">
      <h3 className="mb-3 flex flex-wrap items-baseline gap-x-2 text-14 font-medium leading-[1.43] text-[var(--confirm-title)]">
        <span>{title}</span>
        {showCount ? <span className="text-12 tabular-nums text-[var(--text-secondary)]">{t('settings.ghosts.perm.itemCount', { count: displayFacts.length })}</span> : null}
      </h3>
      <div className="space-y-4">
        {orderedGroups.map(group => (
          <div key={group}>
            {orderedGroups.length > 1 ? (
              <h4 className="mb-2 text-12 font-medium text-[var(--text-secondary)]">{t('settings.ghosts.installConsent.permissionGroups.' + group)}</h4>
            ) : null}
            <PluginPermissionList items={groups.get(group)!} change={change} showAll />
          </div>
        ))}
      </div>
    </section>
  );
}

function ConsentRisks({ risks, updating }: { risks: readonly GhostInstallConsentRisk[]; updating: boolean }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(true);
  const contentId = useId();
  const byConsequence = new Map<GhostInstallConsentRisk['consequence'], GhostInstallConsentRisk[]>();
  for (const risk of risks) {
    const consequence = risk.consequence === 'residentProgram' ? 'localProgram' : risk.consequence;
    const group = byConsequence.get(consequence);
    if (group) group.push(risk);
    else byConsequence.set(consequence, [risk]);
  }
  const added: PluginPermissionFact[] = [];
  const retained: PluginPermissionFact[] = [];
  const copy = 'settings.ghosts.installConsent.';
  const titles: Partial<Record<GhostInstallConsentRisk['consequence'], string>> = {
    localProgram: copy + 'riskOutcomes.localProgram',
    taskControl: copy + 'riskOutcomes.taskControl',
    safetySettings: copy + 'riskOutcomes.safetySettings',
    taskEngine: copy + 'runTaskCommands',
    remoteCommands: copy + 'runRemoteCommands',
    browserControl: 'settings.ghosts.perm.hostTools_browser',
  };
  const groups = [...byConsequence].sort(([a], [b]) => (riskDisplayPriority[a] ?? 4) - (riskDisplayPriority[b] ?? 4));
  for (const [consequence, group] of groups) {
    const permission = group[0]!.permission;
    const titleKey = titles[consequence];
    const descriptions = [t(copy + 'riskConsequences.' + consequence)];
    const onlyRetained = group.every(risk => risk.retained);
    const mixed = updating && !onlyRetained && group.some(risk => risk.retained);
    const background = group.find(risk => risk.consequence === 'residentProgram');
    if (background) {
      const timing = !mixed ? 'residentProgram' : background.retained ? 'residentProgramRetained' : 'residentProgramAdded';
      descriptions.push(t(copy + 'riskConsequences.' + timing));
    } else if (mixed) {
      descriptions.push(t(copy + 'riskScopeExpanded'));
    }
    if (group.some(risk => risk.permission.key.startsWith('browser-native-host:'))) {
      descriptions.push(t(copy + 'riskConsequences.browserNativeProgram'));
    }
    if (group.some(risk => risk.permission.key === 'browser-extension')) {
      descriptions.push(t(copy + 'riskConsequences.browserExtensionConnection'));
    }
    const credentialNames = [...new Set(group.flatMap(risk => risk.credentialNames ?? []))];
    if (credentialNames.length) {
      descriptions.push(t(copy + 'riskConsequences.nativeCredentials', {
        names: credentialNames.join(t(copy + 'valueSeparator')),
      }));
    }
    (onlyRetained ? retained : added).push({
      key: consequence,
      title: titleKey ? t(titleKey) : t('settings.ghosts.perm.' + permission.labelKey, permission.labelArgs),
      icon: permissionItemIcon(permission), descriptions, highRisk: true,
    });
  }
  return (
    <section className="rounded-xl border border-[var(--border-default)]">
      <h3 className="text-14 font-semibold text-[var(--warning-fg)]">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={contentId}
          onClick={() => setExpanded(value => !value)}
          className="flex min-h-9 w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-3 text-left hover:bg-[var(--surface-hover-soft)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
        >
          {t('settings.ghosts.installConsent.risksTitle')}
          <ChevronDown size={16} aria-hidden="true" className={expanded ? 'shrink-0 rotate-180' : 'shrink-0'} />
        </button>
      </h3>
      <div id={contentId} hidden={!expanded} className="border-t border-[var(--border-default)] px-3 pb-3 pt-2.5">
        {added.length ? (
          <div>
            {updating ? <h4 className="mb-2 text-12 font-medium text-[var(--text-secondary)]">{t(copy + 'changedRisks')}</h4> : null}
            <PluginPermissionList items={added} showAll compact />
          </div>
        ) : null}
        {retained.length ? (
          <div className={added.length ? 'mt-4' : undefined}>
            <h4 className="mb-2 text-12 font-medium text-[var(--text-secondary)]">{t('settings.ghosts.installConsent.retainedRisks')}</h4>
            <PluginPermissionList items={retained} showAll compact />
          </div>
        ) : null}
      </div>
    </section>
  );
}

function ConsentOverview({ facts, hideEmptyUpdate = false, identitySource }: { facts: GhostInstallConsentFacts; hideEmptyUpdate?: boolean; identitySource?: PluginIdentitySource }) {
  const { t, i18n } = useTranslation();
  const updating = facts.kind === 'update';
  const authorSummary = facts.summary?.trim();
  const permissions = updating ? facts.added : authorSummary ? [] : facts.permissions.filter(item =>
    item.kind !== 'code' && item.kind !== 'node' && item.key !== 'agent:user-action' &&
    !item.key.startsWith('browser-native-host:'),
  );
  const addedKeys = new Set(permissions.map(item => item.key));
  const removed = updating ? facts.removed.filter(item => !addedKeys.has(item.key)) : [];
  const additions = usePluginConsentPermissionFacts(permissions, facts.uiPresentation?.next, 'overview', identitySource);
  const removals = usePluginConsentPermissionFacts(removed, facts.uiPresentation?.previous, 'overview', identitySource);
  const list = new Intl.ListFormat(i18n?.resolvedLanguage ?? i18n?.language);
  const summarize = (items: readonly PluginPermissionFact[]) => {
    const titles = [...new Set(items.flatMap(item => item.overview ?? [item.title]))];
    const limit = 3;
    const text = list.format(titles.slice(0, limit));
    return titles.length > limit
      ? t('settings.ghosts.installConsent.summaryMore', { items: text, remaining: titles.length - limit })
      : text;
  };
  const additionsText = summarize(additions);
  const removalsText = summarize(removals);
  const accountChanged = updating && facts.builtinOauthClientChanged;
  if (updating && hideEmptyUpdate && !authorSummary && !additionsText && !removalsText && !accountChanged) {
    return null;
  }
  const compactSummary = authorSummary?.replace(/\s+/g, ' ');
  const expandSummary = compactSummary && compactSummary.length > 220;
  return (
    <section className="space-y-1.5">
      <h3 className="text-14 font-semibold text-[var(--confirm-title)]">{t(updating
        ? 'settings.ghosts.contribution.releaseNotes'
        : 'settings.ghosts.installConsent.purposeTitle')}</h3>
      {authorSummary ? (
        <p className="whitespace-pre-wrap break-words text-13 leading-5 text-[var(--confirm-desc)]">
          {expandSummary ? compactSummary.slice(0, 220) + '…' : authorSummary}
        </p>
      ) : null}
      {expandSummary ? (
        <details>
          <summary className="cursor-pointer text-12 text-[var(--text-secondary)]">{t('settings.ghosts.detail.infoTitle')}</summary>
          <p className="mt-1 whitespace-pre-wrap break-words text-13 leading-[1.54] text-[var(--confirm-desc)]">{authorSummary}</p>
        </details>
      ) : null}
      {updating ? (
        <>
          {additionsText || removalsText ? (
            <dl className="space-y-1.5 break-words text-13 leading-[1.54] text-[var(--confirm-desc)]">
              {additionsText ? <div>
                <dt className="font-medium text-[var(--confirm-title)]">{t('settings.ghosts.installConsent.changedSummary')}</dt>
                <dd>{additionsText}</dd>
              </div> : null}
              {removalsText ? <div>
                <dt className="font-medium text-[var(--confirm-title)]">{t('settings.ghosts.installConsent.removedSummary')}</dt>
                <dd>{removalsText}</dd>
              </div> : null}
            </dl>
          ) : null}
          {accountChanged ? <p className="text-13 leading-[1.54] text-[var(--confirm-desc)]">{t('settings.ghosts.installConsent.oauthClientChanged')}</p> : null}
          {!authorSummary && !additionsText && !removalsText && !accountChanged ? (
            <p className="text-13 leading-[1.54] text-[var(--confirm-desc)]">{t('settings.ghosts.contribution.noReleaseNotes')}</p>
          ) : null}
        </>
      ) : !authorSummary ? (
        <p className="break-words text-13 leading-[1.54] text-[var(--confirm-desc)]">
          {additionsText || t('settings.ghosts.installConsent.noPurpose')}
        </p>
      ) : null}
    </section>
  );
}

export function GhostInstallConsentContent({ facts, origin, communityMarket, capabilityOnly = false, replacement = false, sourceChanged = false, originSourceChanged = false, originSource, runningEngineTurnCount, allowDeferAfterEngineTurns = false, identitySource }: {
  identitySource?: PluginIdentitySource;
  facts: GhostInstallConsentFacts; origin?: GhostInstallConsentRequest['origin'];
  communityMarket?: GhostInstallConsentRequest['communityMarket'];
  capabilityOnly?: boolean; replacement?: boolean; sourceChanged?: boolean;
  originSourceChanged?: boolean;
  originSource?: GhostInstallConsentRequest['originSource'];
  runningEngineTurnCount?: number;
  allowDeferAfterEngineTurns?: boolean;
}) {
  const { t } = useTranslation();
  const activeEngineTurns = validRunningEngineTurnCount(runningEngineTurnCount);
  const sourceChangedNotice = ghostInstallSourceChangedNoticeKey({
    origin, originSource, ...(originSourceChanged ? { originSourceChanged: true } : {}),
  });
  const [expanded, setExpanded] = useState(capabilityOnly);
  const updating = facts.kind === 'update';
  const items = updating ? facts.added : facts.permissions;
  const sourceNotice = updating ? undefined : ghostInstallSourceNoticeKey(origin, communityMarket);
  const notices = [
    sourceNotice,
    replacement ? 'sharing.localReplaceNotice' : undefined,
    replacement ? sourceChanged ? 'settings.ghosts.installConsent.sourceChanged' : 'sharing.localReplaceRetainsState' : undefined,
    capabilityOnly && updating && facts.builtinOauthClientChanged ? 'settings.ghosts.installConsent.oauthClientChanged' : undefined,
  ].filter((key): key is string => !!key);
  const unchangedPages = updating ? facts.unchangedPageBrowserFeatures : undefined;
  const unchangedPageSummary = pageBrowserFeatureSummary(unchangedPages, t);
  const hasPermissions = items.length > 0 || (updating && facts.removed.length > 0) || Boolean(unchangedPageSummary);
  return (
    <div className="space-y-4">
      {activeEngineTurns > 0 ? (
        <p className="text-13 font-medium text-[var(--warning-fg)]">
          {t(
            allowDeferAfterEngineTurns
              ? 'settings.ghosts.installConsent.runningEngineTasksWarningDeferrable'
              : 'settings.ghosts.installConsent.runningEngineTasksWarning',
            { count: activeEngineTurns },
          )}
        </p>
      ) : null}
      {sourceChangedNotice ? (
        <p className="text-13 font-medium text-[var(--warning-fg)]">{t(sourceChangedNotice)}</p>
      ) : null}
      {!capabilityOnly ? <ConsentOverview facts={facts} hideEmptyUpdate={activeEngineTurns > 0} identitySource={identitySource} /> : null}
      {!capabilityOnly && facts.risks?.length ? <ConsentRisks risks={facts.risks} updating={updating} /> : null}
      {notices.length ? (
        <div className="space-y-2">
          {notices.map(key => <p key={key} className="text-13 leading-5 text-[var(--confirm-desc)]">{t(key)}</p>)}
        </div>
      ) : null}
      {unchangedPageSummary && <p className="text-13 leading-[1.54] text-[var(--confirm-desc)]">{unchangedPageSummary}</p>}
      {hasPermissions ? (
        <details open={expanded}>
          <summary onClick={event => { event.preventDefault(); setExpanded(value => !value); }} className="cursor-pointer rounded-sm text-13 font-medium leading-5 text-[var(--text-primary)]">
            {t('settings.ghosts.detail.permissionsTitle')}
          </summary>
          {expanded ? <div className="mt-3">
            {items.length ? <ConsentSection title={t(updating
              ? 'settings.ghosts.installConsent.addedTitle'
              : 'settings.ghosts.installConsent.grantsTitle')}
              items={items} ui={facts.uiPresentation?.next} showCount={!updating} change={updating ? 'added' : undefined}
              fullSubjectDetails={capabilityOnly} identitySource={identitySource} /> : null}
            {updating && facts.removed.length ? <ConsentSection title={t('settings.ghosts.installConsent.removedTitle')}
              items={facts.removed} ui={facts.uiPresentation?.previous} change="removed" fullSubjectDetails={capabilityOnly} identitySource={identitySource} /> : null}
            {unchangedPageSummary && <PluginPermissionList compact items={[{
              key: 'ui:pages', title: t('settings.ghosts.perm.mcpUi'),
              descriptions: pageBrowserFeatureLines(unchangedPages, t),
              technicalDetails: [t('settings.ghosts.perm.pageBrowserFeatureDetail')],
            }]} />}
            {updating && facts.unchangedCount > 0 ? <p className="mt-3 text-12 leading-5 text-[var(--text-secondary)]">
              {t('settings.ghosts.installConsent.unchangedCount', { count: facts.unchangedCount })}
            </p> : null}
          </div> : null}
        </details>
      ) : !updating ? <p className="text-13 leading-5 text-[var(--confirm-desc)]">
        {t('settings.ghosts.installConsent.noPermissions')}
      </p> : null}
    </div>
  );
}

function isConsentRequest(payload: unknown): payload is GhostInstallConsentRequest {
  if (!payload || typeof payload !== 'object') return false;
  const request = payload as Partial<GhostInstallConsentRequest>;
  const facts = request.facts as Partial<GhostInstallConsentFacts> | undefined;
  return (
    typeof request.requestId === 'string' &&
    (request.initiator === 'user' || request.initiator === 'agent') &&
    typeof request.origin === 'string' &&
    !!facts &&
    (facts.kind === 'install' || facts.kind === 'update') &&
    typeof facts.name === 'string' &&
    typeof facts.version === 'string'
  );
}

export function GhostInstallConsentHost() {
  const { t } = useTranslation();
  const { confirm, confirmThree } = useConfirmDialog();

  useEffect(() => window.electronAPI?.pluginMarket?.onInstallProgress?.((progress, ownerStamp) => {
    if (progress.deferredFailurePluginName === undefined || !isDataOwnerPushStampCurrent(ownerStamp)) return;
    toast.error(t('settings.ghosts.toast.scheduledUpdateFailed', { name: progress.deferredFailurePluginName }));
  }), [t]);

  useEffect(() => {
    const aborts = new Map<string, AbortController>();
    let disconnect: (() => void) | undefined;
    const unsubscribeDismissed = window.electronAPI.ghosts.onInstallConsentDismissed(
      (payload) => {
        if (payload && typeof payload.requestId === 'string') {
          aborts.get(payload.requestId)?.abort();
        }
      },
    );
    const unsubscribeRequest = window.electronAPI.ghosts.onInstallConsentRequest(
      (payload, ownerStamp) => {
        if (!isConsentRequest(payload)) return;
        const request = payload;
        const abort = new AbortController();
        aborts.set(request.requestId, abort);
        if (window.electronAPI.hostConnection?.client === 'browser') {
          disconnect ??= window.electronAPI.hostConnection.onStateChanged(state => {
            if (state.status !== 'connected') for (const pendingAbort of aborts.values()) pendingAbort.abort();
          });
        }
        void (async () => {
          let confirmed = false;
          let deferAfterEngineTurns = false;
          try {
            if (ownerStamp !== undefined && !isDataOwnerPushStampCurrent(ownerStamp)) return;
            const { facts } = request;
            const capabilityOnly = request.purpose === 'task-capability' || request.purpose === 'ui-capability';
            const replacement = request.purpose === 'share-replace' && facts.kind === 'update';
            const activeEngineTurns = validRunningEngineTurnCount(request.runningEngineTurnCount);
            const canDeferAfterTasks = activeEngineTurns > 0 && request.allowDeferAfterEngineTurns === true && !capabilityOnly && !replacement;
            const source = ghostInstallConsentSourceLabel(t, request);
            const dialogOptions = {
              title:
                capabilityOnly ? facts.name : replacement
                  ? t('sharing.localReplaceTitle', { name: facts.name }) : facts.kind === 'install'
                  ? t('settings.ghosts.installConsent.installTitle', { name: facts.name })
                  : t('settings.ghosts.installConsent.updateTitle', { name: facts.name }),
              description:
                capabilityOnly ? t('settings.ghosts.installConsent.addedTitle') : facts.kind === 'install'
                  ? t('settings.ghosts.installConsent.installMeta', {
                      version: facts.version,
                      source,
                    })
                  : t('settings.ghosts.installConsent.updateMeta', {
                      from: facts.previousVersion,
                      to: facts.version,
                      source,
                    }),
              content: <>
                {pluginSourceWarningKey(request.installationSource) && (facts.kind === 'install' ? facts.permissions : facts.added).some(item => item.key === 'ui:pages') &&
                  <p className="mb-3 text-13 font-medium text-[var(--warning-fg)]">{t(pluginSourceWarningKey(request.installationSource)!)}</p>}
                {request.target && <div className="mb-3 space-y-2 text-13 leading-5 text-[var(--confirm-desc)]">
                  <p>{t('settings.ghosts.installConsent.targetIdentity', { name: request.target.namespace === 'local' ? t('settings.ghosts.installConsent.localTarget') : request.target.namespace || t('settings.ghosts.installConsent.personalTarget') })}</p>
                  {request.target.organizationIdentityUnavailable && <p>{t('settings.ghosts.installConsent.localOidcUnavailable')}</p>}
                  {request.target.sourceChanged && !replacement && <p>{t('settings.ghosts.installConsent.sourceChanged')}</p>}
                  {request.target.otherCopies > 0 && <p>{t('settings.ghosts.installConsent.otherCopies', { count: request.target.otherCopies })}</p>}
                </div>}
                <GhostInstallConsentContent key={request.requestId} facts={facts} origin={request.origin} communityMarket={request.communityMarket} capabilityOnly={capabilityOnly}
                  replacement={replacement} sourceChanged={request.target?.sourceChanged}
                  originSourceChanged={request.originSourceChanged === true} originSource={request.originSource}
                  runningEngineTurnCount={activeEngineTurns || undefined}
                  allowDeferAfterEngineTurns={canDeferAfterTasks}
                  identitySource={request.trust === 'cindy-official' ? 'public' : pluginIdentitySourceFromInstallation(request.installationSource?.kind)} />
              </>,
              maxWidth: canDeferAfterTasks ? 540 : 440,
              textClassName: GHOST_INSTALL_CONSENT_TEXT_CLASS,
              contentSelectable: true,
              describeContent: true,
              cancelText: t('settings.ghosts.installConsent.cancel'),
            };
            if (canDeferAfterTasks) {
              const choice = await confirmThree(
                {
                  ...dialogOptions,
                  confirmText: t('settings.ghosts.installConsent.deferUpdateAfterTasks'),
                  tertiaryText: t('settings.ghosts.installConsent.confirmUpdateRunningEngine'),
                },
                abort.signal,
              );
              if (!abort.signal.aborted) {
                if (choice === 'confirm') {
                  confirmed = true;
                  deferAfterEngineTurns = true;
                } else if (choice === 'tertiary') {
                  confirmed = true;
                }
              }
            } else {
              confirmed = await confirm(
                {
                  ...dialogOptions,
                  confirmText:
                    capabilityOnly ? t('settings.ghosts.connections.confirmAllow') : activeEngineTurns > 0
                      ? t('settings.ghosts.installConsent.confirmUpdateRunningEngine') : replacement
                      ? t('sharing.localReplaceButton') : facts.kind === 'install'
                      ? t('settings.ghosts.installConsent.confirmInstall')
                      : t('settings.ghosts.installConsent.confirmUpdate'),
                },
                abort.signal,
              );
              confirmed = confirmed && !abort.signal.aborted;
            }
          } finally {
            aborts.delete(request.requestId);
            if (!aborts.size) { disconnect?.(); disconnect = undefined; }
            try {
              if (deferAfterEngineTurns) {
                await window.electronAPI.ghosts.resolveInstallConsent(request.requestId, confirmed, { deferAfterEngineTurns: true });
              } else {
                await window.electronAPI.ghosts.resolveInstallConsent(request.requestId, confirmed);
              }
            } catch {
            }
          }
        })();
      },
    );
    return () => {
      unsubscribeRequest();
      unsubscribeDismissed();
      disconnect?.();
      disconnect = undefined;
      for (const abort of aborts.values()) abort.abort();
      aborts.clear();
    };
  }, [confirm, confirmThree, t]);

  return null;
}
