import { getPluginHostUi, getPluginToolUi, isInlineComposerAction, parseGhostSystemPromptFragments } from '@cindy/plugin-protocol';
import { ChevronDown, Shield, type LucideIcon } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import type { GhostManifest, GhostPermissionItem } from '../../../shared/ghost';
import type { GhostInstallUiPresentation } from '../../../shared/ghostInstallConsent';
import { pageBrowserFeatureLines, pageBrowserFeatureSummary, permissionItemDetail, permissionItemDisplayedDetail, permissionItemTitle, type PluginIdentitySource } from '../../../shared/ghostPermissionDetail';
import { permissionItemIcon } from './lib/permissionItemIcon';
import { usePluginDetailChoice } from './PluginDetailRecord';

export interface PluginPermissionFact {
  key: string;
  title: string;
  descriptions: readonly string[];
  overview?: readonly string[];
  technicalDetails?: readonly string[];
  icon?: LucideIcon;
  highRisk?: boolean;
}

type PageTools = NonNullable<ReturnType<typeof getPluginToolUi>>['tools'];
type Translate = ReturnType<typeof useTranslation>['t'];

function pluginDetailPermissionItems(items: readonly GhostPermissionItem[], tools: PageTools | undefined, hasConversationPage: boolean) {
  return items.filter(item => {
    const name = item.labelArgs?.name;
    return item.kind !== 'tool' || !name || tools?.[name]?.visibility?.includes('model') !== false;
  }).map(item => {
    if (item.key !== 'ui:pages' || !tools) return item;
    const domains = item.detailArgs?.domains;
    return {
      ...item,
      labelKey: hasConversationPage ? 'mcpUi' : 'uiHost',
      detailKey: domains && domains !== '—' ? 'mcpUiDomains' : undefined,
      detailArgs: domains ? { domains } : undefined,
    };
  });
}

export function usePluginDetailPermissionFacts(items: readonly GhostPermissionItem[], manifest?: GhostManifest, identitySource?: PluginIdentitySource): PluginPermissionFact[] {
  const { t } = useTranslation();
  const tools = manifest && getPluginToolUi(manifest)?.tools;
  const hasConversationPage = tools ? Object.values(tools).some(tool =>
    Boolean(tool.resourceUri) && tool.visibility?.includes('model') !== false,
  ) : false;
  const facts = usePluginPermissionFacts(pluginDetailPermissionItems(items, tools, hasConversationPage), identitySource);
  const page = facts.find(item => item.key === 'ui:pages');
  if (!manifest || !page) return facts;

  const host = getPluginHostUi(manifest);
  const actions = host?.contributions ?? [];
  const inlineOnly = !hasConversationPage && actions.length > 0 && !host?.commands?.length &&
    actions.every(action => isInlineComposerAction(action, host?.views)) &&
    host?.views?.every(view => actions.some(action => action.view === view.id));
  const inlinePositions = inlineOnly ? [...new Set(actions.map(action => action.position))].map(position =>
    t('settings.ghosts.perm.hostUi.contribution', {
      position: t('settings.ghosts.perm.hostUi.positions.' + position.replace('.', '_')),
      kind: t('settings.ghosts.perm.hostUi.kinds.button'),
    }),
  ) : [];
  const hostDescriptions = facts.filter(item => item.key.startsWith('ui:host:') &&
    (!inlineOnly || (!item.key.startsWith('ui:host:view:') && !item.key.startsWith('ui:host:contribution:'))),
  ).flatMap(item => item.descriptions);
  const declaredPage = items.find(item => item.key === 'ui:pages');
  const technicalDetail = declaredPage && permissionItemDetail(declaredPage, t);
  const technicalDetails: string[] = [];
  if (declaredPage?.pageBrowserFeatures?.length) technicalDetails.push(t('settings.ghosts.perm.pageBrowserFeatureDetail'));
  if (technicalDetail && !page.descriptions.includes(technicalDetail)) technicalDetails.push(technicalDetail);
  return facts.filter(item => !item.key.startsWith('ui:host:')).map(item =>
    item === page ? {
      ...page, descriptions: [...inlinePositions, ...hostDescriptions, ...page.descriptions],
      technicalDetails,
    } : item,
  );
}

export function usePluginConsentPermissionFacts(
  items: readonly GhostPermissionItem[], ui?: GhostInstallUiPresentation, view: 'details' | 'overview' | 'capability' = 'details',
  identitySource?: PluginIdentitySource,
): PluginPermissionFact[] {
  const { t, i18n } = useTranslation();
  const overviewOnly = view === 'overview';
  const fullSubjectDetails = view === 'capability';
  const facts = permissionFacts(items, t, i18n?.language, overviewOnly, identitySource);
  const byKey = new Map(items.map(item => [item.key, item]));
  const displayFacts = facts.map(fact => {
    const item = byKey.get(fact.key);
    if (!item) return fact;
    const copy = 'settings.ghosts.installConsent.';
    if (item.key === 'fs') return { ...fact, title: t(copy + 'taskFilesAccess'), descriptions: [t(copy + 'taskFilesAccessDetail')] };
    if (item.key === 'code') return { ...fact, title: t(copy + 'runPluginCode') };
    if (item.key === 'node:execute') return { ...fact, title: t(copy + 'runLocalProgram') };
    if (!fullSubjectDetails && item.key === 'node:resident') return { ...fact, title: t(copy + 'runInBackground') };
    if (!fullSubjectDetails && item.key === 'agent:host-tools:ssh') return { ...fact, title: t(copy + 'runRemoteCommands') };
    if (item.labelKey === 'networkSecretOauth') {
      return {
        ...fact, title: t(copy + 'connectedAccount', item.labelArgs),
        ...(!overviewOnly && !fullSubjectDetails && item.detail ? {
          descriptions: fact.descriptions.filter(text => text !== item.detail), technicalDetails: [item.detail],
        } : {}),
      };
    }
    if (!fullSubjectDetails && item.labelKey === 'toolAutoApprove') {
      return { ...fact, title: t(copy + 'toolWithoutConfirmation'), technicalDetails: [fact.title] };
    }
    if (!fullSubjectDetails && item.labelKey === 'browserNativeHost') {
      return { ...fact, title: t(copy + 'browserRunsLocalProgram'), technicalDetails: [fact.title] };
    }
    if (overviewOnly || !item.detail) return fact;
    if (item.key === 'routine-events') {
      return { ...fact, title: t(copy + 'routineEventsLabel'), descriptions: [t(copy + 'routineEventsConsentDetail')], technicalDetails: [item.detail] };
    }
    if (item.key === 'system-prompt') {
      let fragments: ReturnType<typeof parseGhostSystemPromptFragments>;
      try { fragments = parseGhostSystemPromptFragments(JSON.parse(item.detail)); } catch { }
      const technicalDetails = fragments
        ? fragments.map(fragment => {
          const engines = fragment.agentKinds?.map(kind => ({ cc: 'Claude Code', codex: 'Codex', pi: 'Pi' })[kind])
            .join(t('settings.ghosts.installConsent.valueSeparator')) ?? t('settings.ghosts.installConsent.allEngines');
          return t('settings.ghosts.installConsent.promptFragmentScope', { id: fragment.id, order: fragment.order, engines }) + '\n' + fragment.text;
        })
        : [item.detail];
      return { ...fact, descriptions: fact.descriptions.filter(text => text !== item.detail), technicalDetails };
    }
    if (item.labelKey === 'browserExtension' || item.labelKey === 'nodeSecret') {
      return { ...fact, descriptions: fact.descriptions.filter(text => text !== item.detail), technicalDetails: [item.detail] };
    }
    return fact;
  });
  const related = displayFacts.filter(fact => fact.key === 'ui:pages' || fact.key.startsWith('ui:host:'));
  if (!related.length) return displayFacts;

  const prefix = 'settings.ghosts.perm.hostUi';
  const pages = items.find(item => item.key === 'ui:pages');
  const domains = pages?.detailArgs?.domains;
  const inlineButtons = new Map(ui?.inlineButtons.map(button => ['ui:host:contribution:' + button.id, button.position]));
  const backingViews = new Set(ui?.backingViews.map(id => 'ui:host:view:' + id));
  const descriptions: string[] = [];
  const technicalDetails: string[] = [];
  for (const fact of related) {
    const position = inlineButtons.get(fact.key);
    if (position) descriptions.push(t(prefix + '.contribution', {
      position: t(prefix + '.positions.' + position.replace('.', '_')),
      kind: t(prefix + '.kinds.button'),
    }));
    if (fact.key === 'ui:pages' || position || backingViews.has(fact.key)) {
      technicalDetails.push(...fact.descriptions);
    } else if (!fullSubjectDetails) {
      const item = byKey.get(fact.key)!;
      const summary = permissionItemDetail(item, t, true);
      if (summary) descriptions.push(summary);
      technicalDetails.push(...fact.descriptions.filter(text => text !== summary));
    } else {
      descriptions.push(...fact.descriptions);
    }
  }
  const browserFeatures = pageBrowserFeatureLines(pages?.pageBrowserFeatures, t);
  const overview = [...new Set(descriptions)];
  const featureSummary = pageBrowserFeatureSummary(pages?.pageBrowserFeatures, t);
  if (featureSummary) {
    overview.push(featureSummary);
    technicalDetails.unshift(t('settings.ghosts.perm.pageBrowserFeatureDetail'));
  }
  descriptions.push(...browserFeatures);
  if (domains && domains !== '—') descriptions.push(t('settings.ghosts.perm.mcpUiDomains', { domains }));
  const group: PluginPermissionFact = {
    ...related[0]!,
    title: t(pages && ui?.conversationPage ? 'settings.ghosts.perm.mcpUi' : 'settings.ghosts.perm.uiHost'),
    descriptions: [...new Set(descriptions)],
    ...(overview.length ? { overview } : {}),
    technicalDetails: [...new Set(technicalDetails)].filter(text => !browserFeatures.includes(text)),
    highRisk: related.some(fact => fact.highRisk),
  };
  const groupedKeys = new Set(related.map(fact => fact.key));
  return displayFacts.flatMap(fact => fact === related[0] ? [group] : groupedKeys.has(fact.key) ? [] : [fact]);
}

export function usePluginPermissionFacts(items: readonly GhostPermissionItem[], identitySource?: PluginIdentitySource): PluginPermissionFact[] {
  const { t, i18n } = useTranslation();
  return permissionFacts(items, t, i18n?.language, false, identitySource);
}

function permissionFacts(
  items: readonly GhostPermissionItem[], t: Translate, language?: string, overviewOnly = false, identitySource?: PluginIdentitySource,
): PluginPermissionFact[] {
  const hosts = overviewOnly ? [] : items.filter(item => item.labelKey === 'networkHost' && item.labelArgs?.host);
  const hostText = hosts.map(item => item.labelArgs?.host).join(language?.startsWith('zh') ? '、' : ', ');
  return items.flatMap(item => {
    const host = !overviewOnly && item.labelKey === 'networkHost' && item.labelArgs?.host;
    if (host && item !== hosts[0]) return [];
    const detail = overviewOnly ? undefined : permissionItemDetail(item, t);
    return [{
      key: item.key,
      title: hosts.length > 1 && host ? t('settings.ghosts.perm.networkHosts') : permissionItemTitle(item, t, identitySource),
      descriptions: overviewOnly ? [] :
        [hosts.length > 1 && host ? hostText : '', detail, permissionItemDisplayedDetail(item), ...pageBrowserFeatureLines(item.pageBrowserFeatures, t)].filter((value): value is string => Boolean(value)),
      icon: permissionItemIcon(item),
      highRisk: item.detailKey === 'nodeRuntimeDetail' || item.detailKey === 'nodeMcpDetail' || item.detailKey === 'nodeInheritEnvDetail' ||
        detail?.startsWith('高风险') || detail?.startsWith('高風險') || detail?.startsWith('High risk'),
    }];
  });
}

export function PluginLimitedList<T>({ items, limit = 5, choiceKey, className, buttonClassName, renderItem }: {
  items: readonly T[];
  limit?: number;
  choiceKey?: string;
  className?: string;
  buttonClassName?: string;
  renderItem: (item: T) => ReactNode;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = usePluginDetailChoice(choiceKey);
  const id = useId();
  const remaining = items.length - limit;
  return (
    <>
      <ul id={id} className={className}>{(expanded || remaining <= 0 ? items : items.slice(0, limit)).map(renderItem)}</ul>
      {remaining > 0 ? (
        <Button type="button" variant="secondary" tone="quiet" size="sm" className={cn('mt-3', buttonClassName)}
          aria-controls={id} aria-expanded={expanded ?? false} onClick={() => setExpanded(!expanded)}>
          {expanded ? t('settings.ghosts.detail.descriptionCollapse') : t('settings.ghosts.detail.remainingPermissions', { count: remaining })}
          <ChevronDown size={14} aria-hidden="true" className={expanded ? 'rotate-180' : undefined} />
        </Button>
      ) : null}
    </>
  );
}

export function PluginPermissionList({ items, showAll = false, limit = 5, compact = false, choiceKey, change }: {
  items: readonly PluginPermissionFact[];
  showAll?: boolean;
  compact?: boolean;
  limit?: number;
  choiceKey?: string;
  change?: 'added' | 'removed';
}) {
  const { t } = useTranslation();
  return (
    <div>
      <PluginLimitedList items={items} limit={showAll ? items.length : limit} choiceKey={choiceKey} className={compact ? 'space-y-3' : 'space-y-4'}
        renderItem={item => {
          const Icon = item.icon ?? Shield;
          return (
            <li key={item.key} className="flex items-start gap-3">
              <Icon size={18} aria-hidden="true" className={cn('mt-0.5 shrink-0', item.highRisk ? 'text-[var(--warning-fg)]' : 'text-[var(--text-secondary)]')} />
              <div className="min-w-0 flex-1">
                <p className={cn('break-words text-14 font-medium leading-[1.429] text-[var(--text-primary)]', change === 'removed' && 'line-through')}>{item.title}</p>
                {item.descriptions.map((description, index) => (
                  <p key={index} className="mt-1 whitespace-pre-line break-words text-13 leading-[1.54] text-[var(--text-secondary)]">{description}</p>
                ))}
                {item.technicalDetails?.length ? (
                  <details className="mt-2">
                    <summary className="cursor-pointer text-12 text-[var(--text-secondary)]">
                      {t('settings.ghosts.detail.infoTitle')}
                    </summary>
                    {item.technicalDetails.map(detail => (
                      <p key={detail} className="mt-1 whitespace-pre-line break-words text-12 leading-[1.667] text-[var(--text-secondary)]">{detail}</p>
                    ))}
                  </details>
                ) : null}
              </div>
              {change === 'added' ? <Badge>{t('settings.ghosts.installConsent.addedBadge')}</Badge> : null}
            </li>
          );
        }} />
    </div>
  );
}
