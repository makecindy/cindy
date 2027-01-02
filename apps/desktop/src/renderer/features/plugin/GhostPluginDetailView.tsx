import { parsePluginInstallationSource } from '@cindy/maker-shared/mcp-apps';
import { pluginHasToolUi, type GhostReadmeContent } from '@cindy/plugin-protocol';
import type { PreparedPluginContribution } from '../../../shared/pluginContributions';
import { PluginShareButton } from './PluginShareButton';
import { PluginAskCindy } from './PluginAskCindy';
import { PluginUiMenu } from '@/cindy-brain/PluginUiContributions';
import { Button } from '@/components/ui/button';
import { GithubAccountCard } from '@/features/cc-agent/GithubAccountCard';
import { shouldShowOpenPathError } from '../../../shared/openPathResult';

import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  AppWindow,
  AlertTriangle,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  MessageCircle,
  FolderOpen,
  LayoutTemplate,
  MoreVertical,
  PanelRight,
  Info,
  Trash2,
} from 'lucide-react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { formatBytes } from '@/features/cc-agent/workdir-browse/lib/fileMeta';

import { PluginReadmeSection, usePluginReadme } from './PluginReadmeSection';
import { PluginDetailDisclosure, PluginRecentUpdates, usePluginTextLines } from './PluginRecentUpdates';
import { PluginPublisherDescription } from './PluginPublisherBadge';
import { PluginDetailEnableControl, PluginDetailHero, type PluginDetailHeroProps } from './PluginDetailHero';
import { isOrganizationAdoptedPlugin, pluginIdentitySourceOfOrigin, pluginPresentationOrigin } from './lib/pluginMarketPresentation';
import type { PluginMarketItem, PluginMarketUpdate } from '../../../shared/pluginMarket';
import { PluginDetailReviewNavigation } from './PluginReviewPage';
import { GhostLibrarySection } from './GhostLibrarySection';
import { GhostHandoffFilesSection } from './GhostHandoffFilesSection';
import { GhostAccountReuseSection } from './GhostAccountReuseSection';
import { PluginBackgroundTasksSection } from './PluginBackgroundTasksSection';
import { PluginControlPointsSection } from './PluginControlPointsSection';
import { PluginEngineRemoteUseCards, usePluginRemoteUseEngines } from './PluginEngineRemoteUse';
import { PluginEngineIcon } from '@/components/icons/PluginEngineIcon';
import { providerShareGate } from '@/features/provider-share/providerShareFormat';
import { ProviderShareManagePage } from '@/features/provider-share/ProviderShareManagePage';
import { useRemoteControlEnabled } from '@/hooks/useRemoteControlEnabled';
import { PluginTaskPrefs } from '@/cindy-brain/PluginTaskPrefs';
import { PluginFileOpenerSwitch } from './PluginFileOpenerSwitch';
import { GhostSettingsWebview } from '@/cindy-brain/GhostSettingsWebview';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Switch } from '@/components/ui/switch';
import { Tip } from '@/components/ui/tooltip';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import {
  declaredGhostControlPoints,
  ghostDeclaresHiddenTasks,
  ghostInstallApprovalToken,
  ghostToolDeclaresHandoff,
  ghostTrustLabelKey,
  type GhostPermissionItem,
  type GhostToolDecl,
  type InstalledGhost,
} from '../../../shared/ghost';
import { type GhostPluginDetail } from './lib/ghostPluginViewModel';
import { oauthReconnectSuggestionText, type OauthReconnectSuggestion } from './lib/oauthReconnectSuggestion';
import {
  hasPluginPlacementMemory,
  useGlobalTabs,
} from '@/features/right-sidebar/globalTabs';
import {
  openPluginInSidebar,
  resetPluginPlacementAndReturn,
} from '@/features/right-sidebar/pluginPlacement';
import { useTabGroupAssignments } from '@/features/right-sidebar/tabGroups';
import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import { useOptionalAuthUser } from '@/contexts/AuthContext';
import { installedGhostStoragePart } from '../../../shared/pluginIdentity';
import { ghostPluginSummary } from './lib/ghostPluginDetailModel';
import { ghostPluginIconSource } from './lib/ghostPluginViewModel';
import { useProjectedInstalledPluginIcon } from './lib/usePluginMarketIcon';
import { PluginIdentityUseRow } from './PluginIdentityUseRow';
import { PluginLimitedList, PluginPermissionList, usePluginPermissionFacts, usePluginDetailPermissionFacts, type PluginPermissionFact } from './PluginPermissionList';
import {
  PluginDetailPermissionRow, PluginDetailRecord, PluginDetailRecordRow, PluginDetailSection,
  usePluginDetailChoice, usePluginDetailLayout, usePluginDetailRelaxed,
} from './PluginDetailRecord';
import { PluginMoreDetails, type PluginRelatedCatalog } from './PluginMoreDetails';
import { PluginInstalledDetailFrame } from './PluginDetailTopBar';
import { PluginInstallRing } from './PluginInstallRing';
import { usePluginInstallProgress } from './lib/pluginInstallProgress';
import './plugin-motion.css';
import './plugin-detail-layout.css';

interface GhostPluginDetailViewProps {
  remoteConfiguration?: ReactNode;
  remote?: boolean;
  remoteFileUpdate?: boolean;
  remoteAccountNotice?: string;
  ghost: InstalledGhost | null;
  onSettingsRevealed?: () => void;
  sharePluginId?: string;
  authorReviewPluginId?: string;
  detail: GhostPluginDetail;
  marketItem?: PluginMarketItem | null;
  installationPending?: boolean;
  panelStatus: string | null;
  enabledOverride?: boolean;
  onBack: () => void;
  onManagePublication?: () => void;
  onReviewChanged?: () => void;
  backLabel?: string;
  relatedCatalog?: PluginRelatedCatalog;
  onOpenRelated?: (item: PluginMarketItem) => void;
  publishingSection?: ReactNode;
  onToggle: (enabled: boolean) => void;
  onUse: () => void;
  onTogglePanel?: () => void;
  panelOpen?: boolean;
  mainViewSidebarVisible?: boolean;
  onMainViewSidebarVisibleChange?: (visible: boolean) => void;
  onUpdate: () => void;
  onReapprove?: () => void;
  onUpdateFromFile: () => void;
  updateVersion?: string;
  updateNotes?: string;
  releaseUpdates?: readonly PluginMarketUpdate[];
  updateBusy?: boolean;
  onUninstall: () => void;
  onExport?: () => void;
  onContribute?: () => void;
  contributionBusy?: boolean;
  publishingPreview?: PreparedPluginContribution;
  contributionUnavailableReason?: string;
  toggleDisabled: boolean;
  onIconLoadError?: () => void;
}

const DETAIL_SURFACE_CLASS =
  'border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]';
const TOOL_SURFACE_CLASS =
  'border border-[color-mix(in_srgb,var(--border-default)_72%,transparent)] bg-[color-mix(in_srgb,var(--surface-elevated)_82%,var(--surface))]';
const DETAIL_SURFACE_INTERACTIVE_CLASS =
  'transition-[background-color,border-color,transform] duration-150 hover:border-[var(--border-default)] hover:bg-[color-mix(in_srgb,var(--surface-elevated)_96%,var(--surface))] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] active:scale-[0.99]';

export function PluginDetailUseActions({
  canUse,
  tabPanel,
  panelOpen = false,
  enabled,
  restartRequired = false,
  demotePrimary = false,
  onChat,
  onTogglePanel,
}: {
  canUse: boolean;
  tabPanel: boolean;
  panelOpen?: boolean;
  enabled: boolean;
  restartRequired?: boolean;
  demotePrimary?: boolean;
  onChat: () => void;
  onTogglePanel?: () => void;
}) {
  const { t } = useTranslation();
  if (!canUse && !tabPanel) return null;
  const disabled = !enabled || restartRequired;
  const disabledTitle = !enabled ? t('settings.ghosts.detail.useDisabled') : undefined;
  return (
    <>
      {canUse ? (
        <Button
          variant={demotePrimary ? 'secondary' : 'cta'}
          size="lg"
          type="button"
          onClick={onChat}
          disabled={disabled}
          title={disabledTitle}
        >
          <MessageCircle size={14} aria-hidden="true" />
          {t('settings.ghosts.detail.chatAction')}
        </Button>
      ) : null}
      {tabPanel ? (
        <Button
          variant={canUse || panelOpen || demotePrimary ? 'secondary' : 'cta'}
          size="lg"
          type="button"
          onClick={onTogglePanel ?? onChat}
          disabled={disabled}
          title={disabledTitle}
        >
          <PanelRight size={14} aria-hidden="true" />
          {t(
            panelOpen
              ? 'settings.ghosts.detail.closePanelAction'
              : 'settings.ghosts.detail.openPanelAction',
          )}
        </Button>
      ) : null}
    </>
  );
}

export function GhostPluginDetailView({
  remote = false,
  remoteFileUpdate = false,
  remoteAccountNotice,
  remoteConfiguration,
  ghost,
  onSettingsRevealed,
  sharePluginId,
  authorReviewPluginId,
  detail,
  panelStatus,
  enabledOverride,
  onBack,
  onManagePublication,
  onReviewChanged,
  backLabel,
  relatedCatalog,
  onOpenRelated,
  publishingSection,
  onToggle,
  onUse,
  onTogglePanel,
  panelOpen = false,
  marketItem,
  installationPending = false,
  mainViewSidebarVisible = true,
  onMainViewSidebarVisibleChange,
  onUpdate,
  onReapprove,
  onUpdateFromFile,
  updateVersion,
  updateNotes,
  releaseUpdates,
  updateBusy = false,
  onUninstall,
  onExport,
  onContribute,
  contributionBusy = false,
  publishingPreview,
  contributionUnavailableReason,
  toggleDisabled,
  onIconLoadError,
}: GhostPluginDetailViewProps) {
  const { t, i18n } = useTranslation();
  const settingsSection = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const section = settingsSection.current;
    if (!onSettingsRevealed || !section) return;
    section.scrollIntoView({ block: 'start' });
    section.focus({ preventScroll: true });
    onSettingsRevealed();
  }, [onSettingsRevealed]);
  const uiLanguage = i18n.resolvedLanguage ?? i18n.language;
  const presentationOrigin = marketItem ? pluginPresentationOrigin(marketItem) : detail.origin;
  const organizationAdopted = marketItem ? isOrganizationAdoptedPlugin(marketItem) : detail.organizationAdopted === true;
  const publisherKind = marketItem?.sourceType === 'server' && marketItem.scope === 'public'
    ? marketItem.publisherKind : detail.publisherKind;
  const byokManagedLabel = detail.byokManagedBy ? t('newChat.pluginEngines.byokEnterpriseManaged') : undefined;
  const byokProviderNames = detail.byokManagedBy?.join(' · ');
  const installationLabel = byokManagedLabel ?? (detail.installationLabelKey
    ? t(`settings.ghosts.detail.${detail.installationLabelKey}`, { name: detail.installationNamespace })
    : undefined);
  const updateProgress = usePluginInstallProgress(remote ? null : marketItem?.pluginId);
  const updateFailed = updateProgress?.download.phase === 'failed';
  const updateLabel =
    !updateVersion || updateVersion === detail.version
      ? t('settings.ghosts.market.update')
      : t('settings.ghosts.market.updateTo', { version: updateVersion });
  const targetReleaseNotes = updateVersion ? updateNotes?.trim() : undefined;
  const noteVersion = targetReleaseNotes && updateVersion ? updateVersion : detail.version;
  const fallbackNotes = targetReleaseNotes || detail.releaseNotes?.trim();
  const publicationBlocked = publishingPreview?.preflight?.actions.canSubmit === false;
  const [githubConnectionVersion, setGithubConnectionVersion] = useState(0);
  const [taskApprovalPending, setTaskApprovalPending] = useState(false);
  const [browserActivation, setBrowserActivation] = useState<{ id: string; state: 'pending' | 'done' | 'failed' } | null>(null);
  const needsReapproval = detail.approvalState !== 'approved';
  const restartRequired = !remote && detail.restartRequired === true;
  const enabled = (enabledOverride ?? detail.enabled) && !needsReapproval;
  const authorizationExpired = !remote && enabled && detail.oauthAuthorizationExpired;
  const reconnectSuggested = !remote && enabled ? detail.oauthReauthorizationSuggested : undefined;
  const hasGithubConnection =
    !remote && !needsReapproval &&
    ghost?.manifest.network?.secrets?.some(secret => secret.source === 'gh-cli') === true;
  const remoteUseEngines = usePluginRemoteUseEngines(!remote && ghost ? detail.id : null);
  const remoteControlEnabled = useRemoteControlEnabled();
  const [shareManageSelection, setShareManageSelection] = useState<{ ghostId: string; engineKey: string } | null>(null);
  const shareManageEngine = !remote && shareManageSelection?.ghostId === detail.id
    ? remoteUseEngines.find((engine) => engine.key === shareManageSelection.engineKey && engine.remoteUse?.shareSupported === true) ?? null
    : null;
  const hasConfiguration =
    (hasGithubConnection && Boolean(ghost?.manifest.routineEvents)) ||
    Boolean(ghost?.manifest.browserExtension) ||
    Boolean(ghost?.manifest.fileOpener) ||
    detail.hasMainView ||
    detail.hasSettingsUi ||
    detail.hasTaskPreferences ||
    remoteUseEngines.length > 0;
  const summary = ghostPluginSummary(detail.description, detail.ghostId);
  const localUpdateAvailable = !detail.byokManagedBy && (!remote || remoteFileUpdate) && ghost?.publishingSource?.kind !== 'public-market';
  const hasAdditionalActions = localUpdateAvailable || onExport !== undefined;
  const { readme } = usePluginReadme(
    ghost ? `${detail.id}@${ghost.manifest.version}@${uiLanguage}` : null,
    ghost?.manifest.readme && !remote ? () => window.electronAPI.ghosts.readme(detail.id, uiLanguage) : null,
  );
  const membershipKind = useOptionalAuthUser()?.membershipKind;
  const identitySource = pluginIdentitySourceOfOrigin(presentationOrigin, ghost && !remote ? { ghost, membershipKind } : undefined);
  const permissionFacts = usePluginDetailPermissionFacts(detail.permissions.filter(item => item.kind !== 'tool'), ghost?.manifest, identitySource);
  const toolUiDeclared = Boolean(ghost && pluginHasToolUi(ghost.manifest));
  const accountReuseDeclared = ghost?.manifest.network?.secrets?.some(
    secret => !secret.source || secret.source === 'user' || secret.source === 'oauth',
  ) === true;
  const libraryDeclared = ghost?.manifest.library === true;
  const handoffDeclared = (ghost?.manifest.tools ?? []).some(tool => ghostToolDeclaresHandoff(tool));
  const controlPointsDeclared = Boolean(ghost && declaredGhostControlPoints(ghost.manifest).length);
  const hiddenTasksDeclared = ghostDeclaresHiddenTasks(ghost?.manifest);
  const layout = usePluginDetailLayout({
    id: `installed:${detail.id}`,
    navigationScope: !remote && relatedCatalog?.local ? relatedCatalog.cache : undefined,
    hasParent: Boolean(backLabel),
    blocks: {
      description: Boolean(summary), updates: Boolean(releaseUpdates?.length || fallbackNotes),
      readme: Boolean(readme?.markdown.trim()), permissions: permissionFacts.length > 0, facts: true,
    },
  });
  const localShareAvailable = !remote && ghost?.publishingSource?.kind === 'local' &&
    ghost.approval.state === 'approved' && ghost.namespaceState === 'confirmed' && (ghost.namespace === null || ghost.namespace === 'local') &&
    !ghost.builtin;
  const detailIcon = useProjectedInstalledPluginIcon({
    iconDataUrl: detail.iconDataUrl,
    localIconDataUrl: ghostPluginIconSource(ghost?.iconDataUrl),
    marketItem,
  });

  if (shareManageEngine) {
    return (
      <main className="app-wallpaper-surface plugin-motion-root h-full min-h-0 w-full overflow-hidden bg-[var(--surface)]">
        <div className="mx-auto flex h-full w-full max-w-[824px] flex-col px-3 max-[760px]:px-1">
          <ProviderShareManagePage
            key={`local:${shareManageEngine.providerId}`}
            providerId={shareManageEngine.providerId}
            providerName={shareManageEngine.name}
            providerIcon={<PluginEngineIcon size={18} iconDataUrl={shareManageEngine.iconDataUrl} />}
            backLabel={detail.name}
            gate={providerShareGate({
              remoteControlEnabled,
              invocationEnabled: shareManageEngine.remoteUse?.enabled === true,
            })}
            onBack={() => setShareManageSelection(null)}
          />
        </div>
      </main>
    );
  }

  return (
    <PluginDetailReviewNavigation identity={`installed:${detail.id}`}
      marketItem={marketItem}
      pluginId={remote ? undefined : marketItem?.sourceType === 'server' ? marketItem.pluginId : authorReviewPluginId}
      name={detail.name} installedVersion={detail.version}
      pluginFallback={{ ghostId: detail.ghostId, description: detail.description, whenToUse: ghost?.manifest.whenToUse, enabled }}
      onChanged={onReviewChanged}>
    {({ openReviews, showShortcut, leaveDetail, renderDetails }) => (
    <PluginInstalledDetailFrame
      label={backLabel ?? t('settings.ghosts.detail.backToList')}
      onBack={() => {
        layout.rememberBack();
        if (leaveDetail) leaveDetail(onBack);
        else onBack();
      }}
      layout={layout}
      actions={<>
          {openReviews ? <span hidden={!showShortcut} className={showShortcut ? undefined : 'hidden'}>
            <Button variant="secondary" size="sm" onClick={openReviews}>{t('settings.ghosts.reviews.view')}</Button>
          </span> : null}
          {sharePluginId ? <PluginShareButton pluginId={sharePluginId} allowReview={!remote} onReviewChanged={onReviewChanged} /> : localShareAvailable && ghost ? <PluginShareButton ghost={ghost} /> : null}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Tip text={t('settings.ghosts.detail.moreActions')}>
                <Button variant="secondary" tone="quiet" size="lg" className="w-9 px-0"
                  aria-label={t('settings.ghosts.detail.moreActions')}>
                  <MoreVertical size={18} aria-hidden="true" />
                </Button>
              </Tip>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              sideOffset={8}
              className="w-56 p-1.5"
            >
              {localUpdateAvailable ? (
                <DropdownMenuItem
                  onSelect={onUpdateFromFile}
                  disabled={updateBusy || restartRequired}
                >
                  {t('settings.ghosts.detail.updateFromFile')}
                </DropdownMenuItem>
              ) : null}
              {onExport ? (
                <DropdownMenuItem
                  onSelect={onExport}
                  className="gap-2.5"
                >
                  <Download size={15} aria-hidden="true" />
                  {t('settings.ghosts.detail.exportPackage')}
                </DropdownMenuItem>
              ) : null}
              {hasAdditionalActions ? (
                <DropdownMenuSeparator />
              ) : null}
              {!detail.byokManagedBy && <DropdownMenuItem
                onSelect={onUninstall}
                disabled={updateBusy}
                variant="danger"
                className="gap-2.5"
              >
                <Trash2 size={15} aria-hidden="true" />
                {t('settings.ghosts.uninstall')}
              </DropdownMenuItem>}
            </DropdownMenuContent>
          </DropdownMenu>
        </>}
    >
        <PluginDetailHeader
          renderDetails={renderDetails}
          onReviews={openReviews}
          id={detail.id}
          name={detail.name}
          description={summary}
          readme={readme}
          fallbackFacts={{
            permissionCount: permissionFacts.length,
            toolCount: detail.tools.length,
            source: byokManagedLabel ?? (presentationOrigin ? t(`settings.ghosts.page.origin.${presentationOrigin}`) : undefined),
          }}
          author={detail.author}
          version={detail.version}
          marketItem={marketItem}
          origin={presentationOrigin}
          publisherKind={publisherKind}
          organizationAdopted={organizationAdopted}
          byokManaged={Boolean(detail.byokManagedBy)}
          installationPending={installationPending}
          versionLabel={updateVersion ? 'installed' : 'current'}
          iconDataUrl={detailIcon.iconDataUrl}
          placeholderIconDataUrl={detailIcon.placeholderIconDataUrl}
          iconAbsent={detailIcon.iconAbsent}
          onIconLoad={detailIcon.onIconLoad}
          onIconLoadError={
            detailIcon.onIconLoadError
              ? () => detailIcon.onIconLoadError?.(onIconLoadError)
              : onIconLoadError
          }
          sourceNotice={byokProviderNames ? (
            <p className="mt-3 text-12 leading-[1.667] text-[var(--text-tertiary)]">
              <span>{t('newChat.pluginEngines.byokManagedInstallation')}</span> · <span>{t('newChat.pluginEngines.byokManaged', { name: byokProviderNames })}</span>
            </p>
          ) : !remote && !detail.byokManagedBy && detail.byokBindingRequired ? (
            <p className="mt-3 text-13 leading-[1.54] text-[var(--text-secondary)]">
              {t('newChat.pluginEngines.byokBindingRequired')}
            </p>
          ) : !detail.byokManagedBy && marketItem && marketItem.sourceType !== 'server' ? (
            <p className="mt-3 text-12 leading-[1.667] text-[var(--text-tertiary)]">
              {t('settings.ghosts.installConsent.customMarketSourceNotice')}
            </p>
          ) : null}
          actions={
            <>
              {needsReapproval && !detail.builtin && onReapprove ? (
                <Button
                  variant="cta"
                  size="lg"
                  type="button"
                  onClick={onReapprove}
                  disabled={updateBusy}
                >
                  {t('settings.ghosts.reapproval.action')}
                </Button>
              ) : (
                <>
                  {!restartRequired && updateProgress && (!updateFailed || updateVersion) ? (
                    <PluginInstallRing
                      label={updateLabel}
                      progress={updateProgress}
                      size={24}
                      explainRetry
                      className="max-w-[260px] px-1 text-13 font-medium"
                    />
                  ) : null}
                  {updateVersion && !marketItem?.pendingUpdateVersion && (!updateProgress || updateFailed) ? (
                    <Button
                      variant="cta"
                      size="lg"
                      loading={updateBusy}
                      type="button"
                      onClick={onUpdate}
                      disabled={updateBusy || restartRequired}
                      aria-label={updateLabel}
                      aria-busy={updateBusy || undefined}
                    >
                      {updateFailed && !restartRequired ? (
                        t('commonUi.retry')
                      ) : (
                        <>
                          <ArrowUp size={14} aria-hidden="true" />
                          {updateLabel}
                        </>
                      )}
                    </Button>
                  ) : null}
                </>
              )}
              {!remote && !needsReapproval ? (
                <PluginDetailUseActions
                  canUse={detail.canUse}
                  tabPanel={detail.tabPanel}
                  panelOpen={panelOpen}
                  enabled={enabled}
                  restartRequired={restartRequired}
                  demotePrimary={Boolean(updateVersion || authorizationExpired || ghost?.oauthScopeStale)}
                  onChat={onUse}
                  onTogglePanel={onTogglePanel}
                />
              ) : null}
              {onManagePublication ? (
                <Button variant="secondary" size="lg" onClick={onManagePublication}>
                  {t('settings.ghosts.contribution.publishing')}
                  <ChevronRight size={14} aria-hidden="true" className="text-[var(--text-secondary)]" />
                </Button>
              ) : !publicationBlocked && onContribute ? (
                <Button
                  variant="secondary"
                  size="lg"
                  onClick={onContribute}
                  loading={contributionBusy}
                  disabled={Boolean(contributionUnavailableReason)}
                  title={contributionUnavailableReason}
                >
                  {t('settings.ghosts.contribution.publishPlugin')}
                </Button>
              ) : null}
              {!remote ? <PluginAskCindy intent="use" name={detail.name} ghostId={detail.ghostId}
                installedVersion={detail.version} enabled={enabled} description={detail.description}
                whenToUse={ghost?.manifest.whenToUse} permissions={permissionFacts} /> : null}
            </>
          }
          enableControl={<PluginDetailEnableControl name={detail.name} enabled={enabled}
            disabled={toggleDisabled || needsReapproval || restartRequired} onToggle={onToggle} />}
          notices={<>
          {restartRequired ? (
            <p role="status" className="mt-3 text-13 text-[var(--warning-fg)]">
              {t('settings.ghosts.errors.restartRequired')}
            </p>
          ) : null}
          {needsReapproval ? (
            <div className={cn('mt-5 rounded-xl px-4 py-3.5', DETAIL_SURFACE_CLASS)} role="status">
              <p className="text-13 font-medium text-[var(--text-primary)]">
                {t('settings.ghosts.reapproval.noticeTitle')}
              </p>
              <p className="mt-1 text-13 leading-5 text-[var(--text-secondary)]">
                {t(
                  detail.builtin
                    ? 'settings.ghosts.reapproval.bodyBuiltinRestart'
                    : detail.approvalState === 'invalid'
                      ? 'settings.ghosts.reapproval.bodyInvalid'
                      : 'settings.ghosts.reapproval.bodyLegacy',
                )}
              </p>
            </div>
          ) : null}
          {!remote && (authorizationExpired || reconnectSuggested || (detail.hasSettingsUi && ghost?.oauthScopeStale)) ? (
            <div className="mt-3 flex flex-wrap gap-2">
              {authorizationExpired ? <OauthScopeStaleBadge expired /> : null}
              {reconnectSuggested ? <OauthReconnectSuggestedBadge suggestion={reconnectSuggested} /> : null}
              {detail.hasSettingsUi && ghost?.oauthScopeStale ? <OauthScopeStaleBadge /> : null}
            </div>
          ) : null}
          {remote && enabled && remoteAccountNotice ? (
            <div className="mt-3"><OauthWarningBadge>{remoteAccountNotice}</OauthWarningBadge></div>
          ) : null}
          </>}
          sections={<>
        <PluginRecentUpdates key={`updates:${detail.id}`} updates={releaseUpdates} fallback={fallbackNotes ? {
          version: noteVersion, releaseNotes: fallbackNotes,
          publishedAt: marketItem?.sourceType === 'server' && marketItem.version === noteVersion ? marketItem.publishedAt : undefined,
        } : undefined} />

        {remote ? remoteConfiguration : hasConfiguration ? (
          <PluginDetailSection title={t('settings.ghosts.detail.configurationTitle')} titleId="ghost-configuration-title">
            <div className="min-w-0 space-y-3">
              {ghost?.manifest.browserExtension ? (
                <div className="flex flex-wrap items-center gap-3">
                  <Button variant="secondary" disabled={!enabled || browserActivation?.id === detail.id && browserActivation.state === 'pending'}
                    onClick={async () => {
                      const id = detail.id;
                      setBrowserActivation({ id, state: 'pending' });
                      try {
                        const result = await window.electronAPI.ghosts.activateBrowser(id);
                        setBrowserActivation({ id, state: result.ok ? 'done' : 'failed' });
                      } catch { setBrowserActivation({ id, state: 'failed' }); }
                    }}>
                    {t('settings.ghosts.detail.browserUse')}
                  </Button>
                  {browserActivation?.id === detail.id && browserActivation.state !== 'pending' ? (
                    <p role="status" className="text-13 leading-5 text-[var(--text-secondary)]">
                      {t(browserActivation.state === 'done' ? 'settings.ghosts.detail.browserActivated' : 'settings.ghosts.detail.browserActivationFailed')}
                    </p>
                  ) : null}
                </div>
              ) : null}
              {detail.hasMainView ? (
                <div
                  className={cn(
                    DETAIL_SURFACE_CLASS,
                    'flex min-h-20 items-center gap-3 rounded-xl px-5 py-4',
                  )}
                >
                  <AppWindow
                    size={18}
                    className="shrink-0 text-[var(--text-tertiary)]"
                    aria-hidden="true"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-14 font-medium leading-[1.571] text-[var(--text-primary)]">
                      {t('settings.ghosts.detail.sidebarEntryTitle')}
                    </p>
                    <p className="mt-0.5 text-13 leading-5 text-[var(--text-secondary)]">
                      {t('settings.ghosts.detail.sidebarEntryDescription', {
                        title: detail.mainViewTitle ?? detail.name,
                      })}
                    </p>
                  </div>
                  <Switch
                    checked={mainViewSidebarVisible}
                    onCheckedChange={onMainViewSidebarVisibleChange}
                    aria-label={t('settings.ghosts.detail.showInSidebar')}
                  />
                </div>
              ) : null}
              {ghost?.manifest.fileOpener && ghost.approval.state === 'approved' && ghost.approvedFileOpenerExtensions?.length ? (
                <PluginFileOpenerSwitch
                  key={JSON.stringify([detail.id, ghost.approvedFileOpenerExtensions])}
                  ghostId={detail.id}
                  name={detail.name}
                  extensions={ghost.approvedFileOpenerExtensions}
                  surfaceClassName={DETAIL_SURFACE_CLASS}
                />
              ) : null}
              {detail.hasSettingsUi ? (
                ghost ? (
                  <div ref={settingsSection} tabIndex={-1}>
                    <GhostSettingsWebview
                      reloadKey={githubConnectionVersion}
                      account={
                        hasGithubConnection ? (
                          <GithubAccountCard
                            pluginSettings
                            includeEvents={ghost.manifest.id === 'cindy-github' && ghost.namespace === null}
                            onConnected={() => setGithubConnectionVersion((version) => version + 1)}
                          />
                        ) : undefined
                      }
                      ghost={ghost}
                      title={t('settings.ghosts.detail.settingsTitle', { name: detail.name })}
                      appearance="plugin"
                    />
                  </div>
                ) : (
                  <div
                    className={cn(
                      DETAIL_SURFACE_CLASS,
                      'flex min-h-20 items-center gap-3 rounded-xl px-5 py-4',
                    )}
                  >
                    <LayoutTemplate
                      size={18}
                      className="shrink-0 text-[var(--text-tertiary)]"
                      aria-hidden="true"
                    />
                    <div className="min-w-0">
                      <p className="text-14 font-medium leading-[1.571] text-[var(--text-primary)]">
                        {t('settings.ghosts.detail.settingsTitle', { name: detail.name })}
                      </p>
                      <p className="mt-0.5 text-13 leading-5 text-[var(--text-secondary)]">
                        {t('settings.ghosts.detail.settingsUnavailableUntilRestore')}
                      </p>
                    </div>
                  </div>
                )
              ) : null}
              <PluginEngineRemoteUseCards
                engines={remoteUseEngines}
                onManageShare={(engine) => setShareManageSelection({ ghostId: detail.id, engineKey: engine.key })}
                surfaceClassName={DETAIL_SURFACE_CLASS}
              />
              {ghost?.manifest.routineEvents ? (
                <p className="text-13 text-[var(--text-secondary)]">
                  {t('routines.pluginCapability')}
                </p>
              ) : null}
              {detail.hasTaskPreferences ? (
                <PluginTaskPrefs ghostId={detail.id} appearance="plugin"
                  showTaskRows={detail.hasPluginTasks}
                  legacyDefault={ghost?.manifest.agent?.errand === true && !ghost.manifest.agent?.tasks && !ghost.manifest.workspace} />
              ) : null}
            </div>
          </PluginDetailSection>
        ) : null}

        <PluginBackgroundTasksSection
          ghostId={detail.id}
          installed={ghost !== null}
          hiddenTasksDeclared={hiddenTasksDeclared}
        />

        {ghost && !remote ? (
          <PluginControlPointsSection
            ghostId={detail.id}
            declared={controlPointsDeclared}
          />
        ) : null}

        {ghost && toolUiDeclared && !remote ? <PluginUiMenu ghostId={detail.id} /> : null}
        {ghost && toolUiDeclared && !remote && enabled && ghost.uiCapabilityApproved !== true ? (
          <Button className="mt-4" variant="secondary" size="sm" disabled={taskApprovalPending} onClick={async () => {
            setTaskApprovalPending(true);
            try { await window.electronAPI.ghosts.requestUiApproval(detail.id); }
            catch { toast.error(t('settings.ghosts.errors.generic')); }
            finally { setTaskApprovalPending(false); }
          }}>{t('settings.ghosts.installConsent.updateNeedsConsent')}</Button>
        ) : null}

        {!remote && enabled && ghost?.manifest.agent?.tasks === true && ghost.taskCapabilityApproved !== true ? (
          <Button variant="secondary" size="sm" className="mt-4" disabled={taskApprovalPending} onClick={async () => {
            setTaskApprovalPending(true);
            try {
              await window.electronAPI.ghosts.requestTaskApproval(detail.id);
            } catch {
              toast.error(t('settings.ghosts.errors.generic'));
            } finally {
              setTaskApprovalPending(false);
            }
          }}>
            {t('settings.ghosts.perm.agentTasksRequest')}
          </Button>
        ) : null}
        {!remote && enabled && ghost?.manifest.agent?.observe === true && ghost.observeCapabilityApproved !== true ? (
          <Button variant="secondary" size="sm" className="mt-4" disabled={taskApprovalPending} onClick={async () => {
            setTaskApprovalPending(true);
            try {
              await window.electronAPI.ghosts.requestTaskApproval(detail.id, 'observe');
            } catch {
              toast.error(t('settings.ghosts.errors.generic'));
            } finally {
              setTaskApprovalPending(false);
            }
          }}>
            {t('settings.ghosts.perm.agentObserveRequest')}
          </Button>
        ) : null}
        {!remote && enabled && ghost?.manifest.agent?.companions === true && ghost.companionsCapabilityApproved !== true ? (
          <Button variant="secondary" size="sm" className="mt-4" disabled={taskApprovalPending} onClick={async () => {
            setTaskApprovalPending(true);
            try {
              await window.electronAPI.ghosts.requestTaskApproval(detail.id, 'companions');
            } catch {
              toast.error(t('settings.ghosts.errors.generic'));
            } finally {
              setTaskApprovalPending(false);
            }
          }}>
            {t('settings.ghosts.perm.agentCompanionsRequest')}
          </Button>
        ) : null}
        {!remote && enabled && ghost?.manifest.agent?.checks === true && ghost.checksCapabilityApproved !== true ? (
          <Button variant="secondary" size="sm" className="mt-4" disabled={taskApprovalPending} onClick={async () => {
            setTaskApprovalPending(true);
            try {
              await window.electronAPI.ghosts.requestTaskApproval(detail.id, 'checks');
            } catch {
              toast.error(t('settings.ghosts.errors.generic'));
            } finally {
              setTaskApprovalPending(false);
            }
          }}>
            {t('settings.ghosts.perm.agentChecksRequest')}
          </Button>
        ) : null}

        {!remote ? <GhostAccountReuseSection key={`${detail.id}:${ghostInstallApprovalToken(ghost?.approval)}`} ghostId={detail.id} enabled={enabled} declared={accountReuseDeclared} /> : null}
        {!remote ? (
          <GhostHandoffFilesSection
            ghostId={detail.id}
            declared={handoffDeclared}
          />
        ) : null}

        {publishingSection}

        <PluginDetailRecord key={`record:${detail.id}`}>
          <PluginPermissionSummary items={permissionFacts} />
          {!remote ? <PluginIdentityUseRow manifest={ghost?.manifest} origin={presentationOrigin} /> : null}
          {!remote && libraryDeclared ? <GhostLibrarySection ghostId={detail.id} enabled={detail.enabled && !needsReapproval} /> : null}
          <DetailsSection
            detail={remote ? { ...detail, installDir: null } : detail}
            marketItem={marketItem}
            panelStatus={panelStatus}
            installationLabel={installationLabel}
            publisherDescription={!detail.byokManagedBy && <PluginPublisherDescription origin={presentationOrigin} kind={publisherKind} organizationAdopted={organizationAdopted} />}
          />
        </PluginDetailRecord>
        {!remote && !needsReapproval && !ghost?.retirement ? (
          <PluginMoreDetails detailId={marketItem?.pluginId ?? `installed:${detail.id}`} catalog={relatedCatalog}
            onSelect={onOpenRelated && (item => { layout.rememberForward(item.pluginId); onOpenRelated(item); })} />
        ) : null}
          </>}
        />
    </PluginInstalledDetailFrame>
    )}
    </PluginDetailReviewNavigation>
  );
}

export function OauthScopeStaleBadge({ expired = false }: { expired?: boolean } = {}) {
  const { t } = useTranslation();
  return <OauthWarningBadge>{t(expired ? 'settings.ghosts.page.oauthAuthorizationExpired' : 'settings.ghosts.detail.oauthScopeStale')}</OauthWarningBadge>;
}

function OauthReconnectSuggestedBadge({ suggestion }: { suggestion: OauthReconnectSuggestion }) {
  const { t } = useTranslation();
  return <OauthWarningBadge>{oauthReconnectSuggestionText(t, suggestion)}</OauthWarningBadge>;
}

function OauthWarningBadge({ children }: { children: string }) {
  return (
    <div
      role="status"
      className="flex w-fit max-w-full items-center gap-1.5 rounded-full bg-[var(--warning-bg-soft)] px-3 py-1.5 text-12 leading-[1.667] text-[var(--text-secondary)]"
    >
      <AlertTriangle size={13} className="shrink-0 text-[var(--warning-fg)]" aria-hidden="true" />
      <span>{children}</span>
    </div>
  );
}

export function PluginDetailHeader({
  description,
  readme,
  sourceNotice,
  notices,
  sections,
  renderDetails,
  children,
  ...hero
}: PluginDetailHeroProps & {
  description: string;
  readme?: GhostReadmeContent | null;
  sourceNotice?: ReactNode;
  notices?: ReactNode;
  sections?: ReactNode;
  renderDetails?: (details: ReactNode) => ReactNode;
  children?: ReactNode;
}) {
  const descriptionBlock = <>
    <PluginDetailDescription key={hero.id} description={description} readme={readme} />
    {sourceNotice}
    {notices}
    {children}
  </>;
  return renderDetails ? (
    <PluginDetailHero {...hero} renderAfterIdentity={facts => renderDetails(<>{facts}<header>{descriptionBlock}</header>{sections}</>)} />
  ) : <>
    <header>
      <PluginDetailHero {...hero} />
      {descriptionBlock}
    </header>
    {sections}
  </>;
}

export function PluginDetailDescription({ description, readme }: {
  description: string;
  readme?: GhostReadmeContent | null;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [choice, setChoice] = usePluginDetailChoice('description');
  const { ref, lines } = usePluginTextLines(description);
  const relaxedDescription = usePluginDetailRelaxed('description');
  const relaxedReadme = usePluginDetailRelaxed('readme');
  const hasReadme = Boolean(readme?.markdown.trim());
  const roomier = choice === undefined && relaxedDescription;
  const preview = choice === undefined && relaxedReadme && hasReadme;
  const expand = choice !== true && (hasReadme || lines > (roomier ? 6 : 3));
  const collapse = choice === true || preview || (roomier && lines > 3);
  if (!description.trim() && !hasReadme) return null;
  return (
    <div className="mt-7">
      <div id={id}>
        <p
          ref={ref}
          className={cn(
            'whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-16 leading-[1.7] text-[var(--text-primary)]',
            choice !== true && (roomier ? 'line-clamp-6' : lines > 3 && 'line-clamp-2'),
          )}
        >
          {description}
        </p>
        {hasReadme && (choice || preview) ? <PluginReadmeSection readme={readme ?? null} preview={preview} /> : null}
      </div>
      {expand || collapse ? (
        <div className="mt-1 flex flex-wrap gap-x-2">
          {expand && <PluginDetailDisclosure expanded={false} controls={id} onClick={() => setChoice(true)}>
            {t('settings.ghosts.detail.descriptionExpand')}
          </PluginDetailDisclosure>}
          {collapse && <PluginDetailDisclosure expanded controls={id} onClick={() => setChoice(false)}>
            {t('settings.ghosts.detail.descriptionCollapse')}
          </PluginDetailDisclosure>}
        </div>
      ) : null}
    </div>
  );
}

export function ToolsSection({ tools }: { tools: readonly (Pick<GhostToolDecl, 'name' | 'description'> & Partial<GhostToolDecl>)[] }) {
  const { t } = useTranslation();
  if (!tools.length) return null;
  return (
    <div className="mt-5">
      <h3 className="mb-2 text-13 font-medium text-[var(--text-secondary)]">
        {t('settings.ghosts.detail.toolsTitle')}{' '}
        <span className="tabular-nums">{t('settings.ghosts.detail.toolCount', { count: tools.length })}</span>
      </h3>
      <PluginLimitedList items={tools} limit={6} choiceKey="tools" className="divide-y divide-[var(--border-default)]"
        renderItem={tool => <ToolDescriptionRow key={tool.name} tool={tool} />} />
    </div>
  );
}

function ToolDescriptionRow({ tool }: { tool: Pick<GhostToolDecl, 'name' | 'description'> }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  const ref = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || expanded) return;
    const measure = () => setClipped(node.scrollHeight > node.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [expanded, tool.description]);
  return (
    <li className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-x-3 gap-y-1 py-3 sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)_auto]">
      <code className="break-words text-13 text-[var(--text-primary)]">{tool.name}</code>
      <p ref={ref} className={cn('whitespace-pre-line break-words text-13 leading-[1.54] text-[var(--text-secondary)]', !expanded && 'line-clamp-2')}>
        {tool.description || t('settings.ghosts.detail.noToolDescription')}
      </p>
      {clipped || expanded ? <Button type="button" tone="quiet" variant="secondary" size="xs" compact className="justify-self-start" aria-expanded={expanded}
        aria-label={t('settings.ghosts.detail.openTool', { name: tool.name })} onClick={() => setExpanded(value => !value)}>
        <ChevronDown size={14} className={expanded ? 'rotate-180' : undefined} aria-hidden="true" />
      </Button> : null}
    </li>
  );
}

export function ToolDescriptionChip({ tool }: { tool: Pick<GhostToolDecl, 'name' | 'description'> & Partial<GhostToolDecl> }) {
  const { t } = useTranslation();
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={t('settings.ghosts.detail.openTool', { name: tool.name })}
          className={cn(
            TOOL_SURFACE_CLASS,
            DETAIL_SURFACE_INTERACTIVE_CLASS,
            'inline-flex h-8 max-w-full items-center rounded-full px-3 text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
          )}
        >
          <code className="truncate font-mono text-13 leading-[1.385]">{tool.name}</code>
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={8}
        className={cn(
          TOOL_SURFACE_CLASS,
          'w-[320px] rounded-xl p-4 text-[var(--text-primary)] shadow-[shadow:var(--shadow-menu)] data-[state=open]:animate-none data-[state=closed]:animate-none',
        )}
      >
        <p className="text-13 leading-5 text-[var(--text-secondary)]">
          {tool.description || t('settings.ghosts.detail.noToolDescription')}
        </p>
      </PopoverContent>
    </Popover>
  );
}

export function PermissionSummary({ items }: { items: readonly GhostPermissionItem[] }) {
  return <PluginPermissionSummary items={usePluginPermissionFacts(items.filter(item => item.kind !== 'tool'))} />;
}

export function PluginPermissionSummary({ items }: { items: readonly PluginPermissionFact[] }) {
  const { t } = useTranslation();
  return (
    <PluginDetailPermissionRow summary={<PluginPermissionCount items={items} />}>
      {limit => items.length ? <PluginPermissionList items={items} limit={limit} choiceKey="permissionList" /> : (
        <p className="text-13 text-[var(--text-tertiary)]">{t('settings.ghosts.market.noPermissions')}</p>
      )}
    </PluginDetailPermissionRow>
  );
}

export function PluginPermissionCount({ items }: { items: readonly PluginPermissionFact[] }) {
  const { t } = useTranslation();
  const count = t('settings.ghosts.perm.itemCount', { count: items.length });
  return items.some(item => item.highRisk) ? `${t('settings.ghosts.detail.includesHighRisk')} · ${count}` : count;
}

export function pluginPackageSizeFacts(t: TFunction, item: PluginMarketItem | null | undefined, installedVersion?: string) {
  if (item?.sourceType !== 'server' || item.sizeBytes === undefined) return [];
  const size = formatBytes(item.sizeBytes);
  const listedVersion = item.version.replace(/^v/, '');
  return [{
    key: 'packageSize',
    label: t('settings.ghosts.detail.infoPackageSize'),
    value: installedVersion !== undefined && installedVersion.replace(/^v/, '') !== listedVersion
      ? t('settings.ghosts.detail.infoPackageSizeWithVersion', { size, version: `v${listedVersion}` })
      : size,
  }];
}

export function DetailsSection({
  detail,
  marketItem,
  panelStatus,
  installationLabel,
  publisherDescription,
}: {
  detail: GhostPluginDetail;
  marketItem?: PluginMarketItem | null;
  panelStatus: string | null;
  installationLabel?: string;
  publisherDescription?: ReactNode;
}) {
  const { t } = useTranslation();
  const installationSource = parsePluginInstallationSource(detail.installationSource);
  const sourceLabel = t(`mcpApps.source.${installationSource.kind}`, { namespace: installationSource.namespace });
  const sourceValue = installationLabel && installationSource.kind !== 'unknown' &&
    installationSource.kind !== 'market' && installationLabel !== sourceLabel
    ? `${installationLabel} · ${sourceLabel}` : installationLabel ?? sourceLabel;
  const trustLabelKey = ghostTrustLabelKey(detail.trust);
  const globalTabs = useGlobalTabs();
  useTabGroupAssignments();
  const installedGhost = useInstalledGhosts().find(
    (ghost) => installedGhostStoragePart(ghost) === detail.id,
  );
  const inSidebar = globalTabs.some(
    (tab) => (tab.state as { instanceId?: string } | null)?.instanceId === detail.id,
  );
  const canResetPlacement = hasPluginPlacementMemory(detail.id);
  const facts: Array<{
    key: string;
    label: string;
    value: string;
    monospace?: boolean;
    action?: ReactNode;
    fullWidth?: boolean;
  }> = [
    {
      key: 'version',
      label: t('settings.ghosts.detail.infoVersion'),
      value: `v${detail.version}`,
    },
    ...pluginPackageSizeFacts(t, marketItem, detail.version),
    ...(detail.author
      ? [
          {
            key: 'author',
            label: t('settings.ghosts.detail.infoAuthor'),
            value: detail.author,
          },
        ]
      : []),
    {
      key: 'source',
      label: t('mcpApps.sourceLabel'),
      value: sourceValue,
    },
    {
      key: 'trust',
      label: t('mcpApps.signatureLabel'),
      value: t(`settings.ghosts.trust.${trustLabelKey}`, {
        publisher: detail.trust.publisherName ?? t('settings.ghosts.trust.unknownPublisher'),
      }),
    },
    {
      key: 'identifier',
      label: t('settings.ghosts.detail.infoId'),
      value: detail.ghostId,
      monospace: true,
    },
    ...(detail.contents.length > 0
      ? [
          {
            key: 'contents',
            label: t('settings.ghosts.detail.infoContents'),
            value: detail.contents
              .map((content) => t(`settings.ghosts.contents.${content}`))
              .join(' · '),
          },
        ]
      : []),
    {
      key: 'panel',
      label: t('settings.ghosts.detail.infoPanel'),
      value:
        detail.panelMinWidth === null
          ? t('settings.ghosts.detail.panelNone')
          : panelStatus || t('settings.ghosts.detail.panelDismissed'),
      ...(detail.panelMinWidth !== null && !detail.tabPanel
        ? {
            action: (
              <span className="flex shrink-0 items-center gap-1">
                {detail.enabled && !inSidebar && (
                  <Button
                    variant="secondary"
                    tone="quiet"
                    size="xs"
                    compact
                    onClick={() => {
                      if (installedGhost) void openPluginInSidebar(installedGhost, 'panel');
                    }}
                  >
                    {t('settings.ghosts.detail.openInSidebar')}
                  </Button>
                )}
                {canResetPlacement && (
                  <Button
                    variant="secondary"
                    tone="quiet"
                    size="xs"
                    compact
                    onClick={() => {
                      if (installedGhost) void resetPluginPlacementAndReturn(installedGhost);
                    }}
                  >
                    {t('settings.ghosts.detail.resetPlacement')}
                  </Button>
                )}
              </span>
            ),
          }
        : {}),
    },
    ...(detail.installDir
      ? [
          {
            key: 'location',
            label: t('settings.ghosts.detail.infoLocation'),
            value: detail.installDir,
            fullWidth: true,
            action: (
              <div className="flex shrink-0 items-center gap-0.5">
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard.writeText(detail.installDir ?? '').then(
                      () => toast.success(t('settings.ghosts.detail.locationCopied')),
                      () => toast.error(t('settings.ghosts.detail.locationCopyFailed')),
                    );
                  }}
                  title={t('settings.ghosts.detail.copyLocation')}
                  aria-label={t('settings.ghosts.detail.copyLocation')}
                  className="grid size-7 shrink-0 place-items-center rounded-lg text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-hover-soft)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                >
                  <Copy size={14} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const installDir = detail.installDir;
                    if (!installDir) return;
                    void window.electronAPI.openPath(installDir).then(
                      (result) => {
                        if (shouldShowOpenPathError(result))
                          toast.error(t('settings.ghosts.errors.generic'));
                      },
                      () => toast.error(t('settings.ghosts.errors.generic')),
                    );
                  }}
                  title={t('settings.ghosts.detail.openLocation')}
                  aria-label={t('settings.ghosts.detail.openLocation')}
                  className="grid size-7 shrink-0 place-items-center rounded-lg text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-hover-soft)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                >
                  <FolderOpen size={14} aria-hidden="true" />
                </button>
              </div>
            ),
          },
        ]
      : []),
  ];
  return <PluginDetailFactsSection facts={facts}>
    {publisherDescription}
    <ToolsSection tools={detail.tools} />
  </PluginDetailFactsSection>;
}

export function PluginDetailFactsSection({
  facts,
  children,
}: {
  facts: readonly {
    key: string;
    label: string;
    value: string;
    monospace?: boolean;
    action?: ReactNode;
    fullWidth?: boolean;
  }[];
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const [choice, setChoice] = usePluginDetailChoice('facts');
  const relaxed = usePluginDetailRelaxed('facts');
  return (
    <PluginDetailRecordRow icon={Info} title={t('settings.ghosts.detail.infoTitle')} open={choice ?? relaxed} onOpenChange={setChoice}>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        {facts.map((fact) => (
          <div key={fact.key} className={cn('min-w-0', fact.fullWidth && 'col-span-full')}>
            <p className="truncate text-13 leading-5 text-[var(--text-secondary)]">{fact.label}</p>
            <ExpandableDetailValue
              label={fact.label}
              value={fact.value}
              monospace={fact.monospace}
              action={fact.action}
            />
          </div>
        ))}
      </div>
      {children}
    </PluginDetailRecordRow>
  );
}

function ExpandableDetailValue({
  label,
  value,
  monospace,
  action,
}: {
  label: string;
  value: string;
  monospace?: boolean;
  action?: ReactNode;
}) {
  const { t } = useTranslation();
  const valueRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);

  useLayoutEffect(() => {
    if (expanded) return;
    const valueElement = valueRef.current;
    if (!valueElement) return;
    const measure = () => {
      setOverflows(valueElement.scrollWidth > valueElement.clientWidth + 1);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(valueElement);
    return () => observer.disconnect();
  }, [expanded, value]);

  const toggleLabel = t(
    expanded
      ? 'settings.ghosts.detail.collapseInfoValue'
      : 'settings.ghosts.detail.expandInfoValue',
    { label },
  );

  return (
    <div className="mt-0.5 flex min-w-0 items-start gap-1">
      <div
        ref={valueRef}
        className={cn(
          'min-w-0 flex-1 text-14 leading-[1.571] text-[var(--text-primary)]',
          expanded ? 'whitespace-pre-wrap break-words' : 'truncate whitespace-nowrap',
          monospace && 'font-mono text-13',
        )}
        title={!expanded ? value : undefined}
      >
        {value}
      </div>
      {action}
      {overflows ? (
        <button
          type="button"
          onClick={() => setExpanded((value) => !value)}
          aria-expanded={expanded}
          aria-label={toggleLabel}
          title={toggleLabel}
          className="grid size-7 shrink-0 place-items-center rounded-full text-[var(--text-tertiary)] transition-colors duration-150 hover:bg-[var(--surface-hover-soft)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        >
          <ChevronDown
            size={15}
            strokeWidth={1.7}
            className={cn('transition-transform duration-150', expanded && 'rotate-180')}
            aria-hidden="true"
          />
        </button>
      ) : null}
    </div>
  );
}
