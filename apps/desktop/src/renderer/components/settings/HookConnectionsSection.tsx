import { FeishuGroupSettingsPanel } from './FeishuGroupSettingsPanel';
import { imBotSettings } from './ImBotSection.settings-search';
import { isProviderCardVisible } from './imBotVisibility';

import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { SETTINGS_HINT, SettingsCard, SettingsRow } from '@/components/ui/settings-rows';
import { Select } from '@/components/ui/select';

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Check, ChevronDown, Plus, Trash2, X } from 'lucide-react';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';

import { Switch } from '@/components/ui/switch';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { useOptionalAuthUser } from '@/contexts/AuthContext';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { extractIpcError } from '@/utils/ipcError';
import { acknowledgeXUsage, isXUsageAcknowledged } from '@/state/xUsageNotice';
import { XUsageGuide } from './XUsageGuide';
import { CompanionXAssignment } from './CompanionXAssignment';
import {
  HOOK_BIND_REASON_ALREADY_BOUND,
  HOOK_BIND_REASON_APP_CHANGED,
  HOOK_BIND_REASON_WECOM_BOT_NOT_CONFIGURED,
  HOOK_BIND_REASON_DINGTALK_BOT_NOT_CONFIGURED,
  HOOK_BIND_REASON_NOT_INSTALLED,
  HOOK_BIND_REASON_TAPTAP_CODE_CONTESTED,
  HOOK_CHAT_WORKSPACE_ALIAS,
  slackHookInstallUrl,
  type HookTeamBindingView,
  type ProviderHookView,
  type ProviderBindingView,
  type FeishuAppView,
  type SlackHookView,
} from '../../../shared/hookControlIpc';

type NeutralCardProvider = 'telegram' | 'x' | 'feishu' | 'discord' | 'wecom' | 'dingtalk' | 'taptap';
import { useHookWorkspacePrefs, WorkspacePrefsEditor } from './HookWorkspacePrefsEditor';
import { ImExistingTasksNote, useImExistingTasks } from './ImExistingTasksNote';
import { HOOK_DEFAULT_PERMISSION_MODE } from './hookWorkspacePrefsLogic';
import { ImChannelSettingsCard } from './ImChannelSettingsCard';
import { ImProjectModelLinkRow } from './ImBotPageParts';
import { useImEntrancePlugins } from './ImPluginEntrances';
import { PLUGIN_ENGINE_DEFAULT_MODEL } from '../../../shared/pluginEngines';
import { ImReplyTargetField, type ImReplyTarget } from './ImReplyTargetField';
import { useBotProfiles } from '@/features/bots/botStore';
import { useSettingsSearchNavigation } from './SettingsSearchNavigation';
import { useSettingsTarget } from './settingsTarget';
import { OrgImPluginRow } from './OrgImPluginRow';
import {
  clearOrgImConnectIntent,
  hasOrgImConnectIntent,
  nextOrgImConnectStep,
  ORG_IM_CONNECT_PROVIDERS,
  subscribeOrgImConnectIntent,
  type OrgImConnectProvider,
  type OrgImConnectStep,
} from './orgImConnectIntent';
import {
  TelegramBehaviorSettings,
} from './TelegramBehaviorSettings';

const REMOVE_PROJECT_PLACES_MAX = 3;
const LINK_CONFIRM_WAIT_MS = 10_000;

export type CindyImCard = 'slack' | 'telegram' | 'x' | 'feishu' | 'discord' | 'wecom' | 'dingtalk' | 'taptap';

export type OfficialImSummary = Partial<Record<CindyImCard, {
  visible: boolean;
  enabled: boolean;
  linked: boolean;
  tone: ChannelBadgeTone;
  label: string;
  companionBotId: string | null;
}>>;

export type HookConnectionsShow = 'list' | CindyImCard | 'projects';

export type ChannelBadgeTone = 'ok' | 'progress' | 'attention' | 'error';

function badgeToneColor(tone: ChannelBadgeTone): string {
  switch (tone) {
    case 'ok':
      return 'var(--settings-badge-connected)';
    case 'progress':
      return 'var(--settings-badge-saved)';
    case 'error':
      return 'var(--settings-badge-error)';
    default:
      return 'var(--settings-badge-needs-config)';
  }
}

function transportBadgeTone(status: SlackHookView['status']): ChannelBadgeTone {
  switch (status) {
    case 'connected':
      return 'ok';
    case 'connecting':
    case 'standby':
      return 'progress';
    case 'error':
      return 'error';
    default:
      return 'attention';
  }
}

export function ChannelStatusBadge({ tone, label }: { tone: ChannelBadgeTone; label: string }) {
  const color = badgeToneColor(tone);
  return (
    <span
      className="inline-flex items-center gap-1.5 rounded-full border border-[var(--settings-badge-border)] bg-[var(--settings-badge-bg)] px-2.5 py-1 text-11 font-medium"
      style={{
        letterSpacing: '0.12px',
        color: tone === 'ok' ? 'var(--settings-badge-connected-text)' : color,
      }}
      role="status"
      aria-live="polite"
    >
      <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: color }} aria-hidden />
      {label}
    </span>
  );
}

function handleRadioGroupKeyDown(e: KeyboardEvent<HTMLDivElement>): void {
  if ((e.target as HTMLElement).closest('[role="radio"]') === null) return;
  const forward = e.key === 'ArrowDown' || e.key === 'ArrowRight';
  const backward = e.key === 'ArrowUp' || e.key === 'ArrowLeft';
  if (!forward && !backward) return;
  const options = [
    ...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:not([disabled])'),
  ];
  if (options.length === 0) return;
  const current = options.indexOf(document.activeElement as HTMLButtonElement);
  const from =
    current >= 0
      ? current
      : Math.max(
          0,
          options.findIndex((o) => o.getAttribute('aria-checked') === 'true'),
        );
  const next = options[(from + (forward ? 1 : -1) + options.length) % options.length];
  e.preventDefault();
  next.focus();
  next.click();
}

function DefaultWorkspaceRadio({
  selected,
  label,
  onSelect,
  disabled = false,
}: {
  selected: boolean;
  label: string;
  onSelect: () => void;
  disabled?: boolean;
}) {
  return (
    <button data-setting-id={imBotSettings.cindy.id}
      type="button"
      role="radio"
      aria-checked={selected}
      aria-label={label}
      aria-disabled={disabled || undefined}
      disabled={disabled}
      title={label}
      tabIndex={selected ? 0 : -1}
      onClick={onSelect}
      className={cn(
        'flex h-5 w-5 shrink-0 items-center justify-center rounded-full border transition-colors',
        selected
          ? 'border-[var(--settings-menu-border-selected)] bg-[var(--settings-menu-bg-selected)] text-[var(--settings-menu-text-selected)]'
          : 'border-[var(--border-default)] text-transparent hover:border-[var(--settings-menu-border-selected)]',
        disabled && 'cursor-not-allowed opacity-40 hover:border-[var(--border-default)]',
      )}
    >
      <Check size={12} aria-hidden />
    </button>
  );
}

export function HookConnectionsSection({ companion, projectsOnly = false, show, onSummary }: {
  companion?: { id: string; name: string };
  projectsOnly?: boolean;
  show?: HookConnectionsShow;
  onSummary?: (summary: OfficialImSummary) => void;
} = {}) {
  const { t } = useTranslation();
  const imPlugins = useImEntrancePlugins();
  const { api, deviceId } = useSettingsTarget();
  const hookControl = api.hookControl;
  const bots = useBotProfiles();
  const { entry, activation } = useSettingsSearchNavigation();
  const personalAccount = useOptionalAuthUser()?.membershipKind === 'personal';
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const [hookState, setHookState] = useState<{ owner: DataOwnerGeneration; view: SlackHookView } | null>(null);
  const hook = hookState?.owner === owner ? hookState.view : null;
  const targetCard = (['slack', 'telegram', 'x', 'feishu', 'discord', 'wecom', 'dingtalk', 'taptap'] as const).find(
    (card) => entry?.targetId === 'cindy-im-' + card || entry?.fallbackTargetId === 'cindy-im-' + card,
  ) ?? null;
  const [expandedCard, setExpandedCard] = useState<CindyImCard | null>(companion ? 'x' : targetCard);
  const projectsSectionRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (targetCard) setExpandedCard(targetCard);
  }, [targetCard, activation]);
  const [companionPending, setCompanionPending] = useState(false);
  const [slackAuthActionPending, setSlackAuthActionPending] = useState(false);
  const slackAuthActionInFlightRef = useRef(false);
  const toggleCard = (card: CindyImCard) =>
    setExpandedCard((current) => (current === card ? null : card));
  const viewRevisionRef = useRef(0);
  const hookRef = useRef<SlackHookView | null>(hook);
  hookRef.current = hook;

  const applyView = useCallback((view: SlackHookView, expectedOwner: DataOwnerGeneration) => {
    if (getDataOwnerGeneration() !== expectedOwner) return;
    setHookState({ owner: expectedOwner, view });
  }, []);
  const applyPushedView = useCallback(
    (view: SlackHookView, expectedOwner: DataOwnerGeneration) => {
      if (getDataOwnerGeneration() !== expectedOwner) return;
      viewRevisionRef.current += 1;
      applyView(view, expectedOwner);
    },
    [applyView],
  );

  useEffect(() => {
    const effectOwner = owner;
    const requestedAtRevision = ++viewRevisionRef.current;
    void hookControl
      .get()
      .then((res) => {
        if (viewRevisionRef.current === requestedAtRevision && getDataOwnerGeneration() === effectOwner) {
          applyView(res.hook, effectOwner);
        }
      })
      .catch(() => {});
    const unsubscribe = hookControl.onStatusChanged((view) => {
      applyPushedView(view, effectOwner);
    });
    return () => {
      viewRevisionRef.current += 1;
      unsubscribe();
    };
  }, [applyPushedView, applyView, hookControl, owner]);

  const runSlackAuthAction = useCallback(
    (
      action: () => Promise<{ hook: SlackHookView }>,
      errorKey:
        | 'settings.remoteControl.hook.toast.toggleFailed'
        | 'settings.remoteControl.hook.toast.actionFailed',
      expand = false,
    ) => {
      if (slackAuthActionInFlightRef.current) return;
      slackAuthActionInFlightRef.current = true;
      setSlackAuthActionPending(true);
      if (expand) setExpandedCard('slack');
      const actionOwner = getDataOwnerGeneration();
      const requestedAtRevision = ++viewRevisionRef.current;
      void action()
        .then((res) => {
          if (viewRevisionRef.current === requestedAtRevision) applyView(res.hook, actionOwner);
        })
        .catch(() => toast.error(t(errorKey)))
        .finally(() => {
          slackAuthActionInFlightRef.current = false;
          setSlackAuthActionPending(false);
        });
    },
    [applyView, t],
  );

  const handleToggle = useCallback(
    (enabled: boolean) => {
      runSlackAuthAction(
        () => hookControl.setEnabled(enabled),
        'settings.remoteControl.hook.toast.toggleFailed',
        enabled,
      );
    },
    [runSlackAuthAction],
  );

  const multiUi = hook !== null && (hook.serverMultiTeam || hook.bindings.length > 0);
  const activeTeams = hook?.bindings.filter((b) => !b.displaced) ?? [];
  const communicationTeams = hook?.serverSlackCommunications ? hook.bindings.filter((b) => b.communicationsEnabled !== undefined) : [];
  const displacedCount = hook?.bindings.filter((b) => b.displaced && b.communicationsEnabled === undefined).length ?? 0;
  const pendingIssueCount = (hook !== null && hook.pendingBind !== null ? 1 : 0) + displacedCount;

  const [selectingWorkingDevice, setSelectingWorkingDevice] = useState(false);
  const workingSelectionSequence = useRef(0);
  const selectingWorkingBindingId = useRef<string | null>(null);
  const selectWorkingDevice = async (bindingId?: string) => {
    const sequence = ++workingSelectionSequence.current;
    selectingWorkingBindingId.current = bindingId ?? hookRef.current?.feishu.binding?.bindingId ?? null;
    setSelectingWorkingDevice(true);
    try {
      if (bindingId === undefined) await hookControl.providerBindSelect('feishu');
      else await hookControl.providerBindSelect('feishu', bindingId);
      if (mountedRef.current && workingSelectionSequence.current === sequence) {
        toast.success(t('settings.remoteControl.hook.feishu.workingDeviceSet'));
      }
    } catch {
      if (mountedRef.current && workingSelectionSequence.current === sequence) {
        toast.error(t('settings.remoteControl.hook.toast.actionFailed'));
      }
    } finally {
      if (mountedRef.current && workingSelectionSequence.current === sequence) {
        selectingWorkingBindingId.current = null;
        setSelectingWorkingDevice(false);
      }
    }
  };

  const runHookAction = useCallback(
    (
      action: () => Promise<{ hook: SlackHookView }>,
      options?: { localizedErrorOnly?: boolean },
    ) => {
      const actionOwner = getDataOwnerGeneration();
      const requestedAtRevision = ++viewRevisionRef.current;
      void action()
        .then((res) => {
          if (viewRevisionRef.current === requestedAtRevision) applyView(res.hook, actionOwner);
        })
        .catch((err: unknown) => {
          const localizedFallback = t('settings.remoteControl.hook.toast.actionFailed');
          toast.error(
            options?.localizedErrorOnly
              ? localizedFallback
              : (extractIpcError(err)?.message ?? localizedFallback),
          );
        });
    },
    [applyView, t],
  );

  const handleReauthorize = useCallback(
    (mode: 'enable' | 'add' | 'rebind' | 'communications', teamId?: string) => {
      const action =
        mode === 'communications' && teamId
          ? () => hookControl.setSlackCommunications(teamId, true)
          : mode === 'enable'
          ? () => hookControl.setEnabled(true)
          : mode === 'rebind' && teamId
            ? () => hookControl.rebindTeam(teamId)
            : () => hookControl.addBinding();
      runSlackAuthAction(action, 'settings.remoteControl.hook.toast.actionFailed', true);
    },
    [runSlackAuthAction],
  );

  const setProviderDefaultWorkspace = useCallback(
    async (provider: NeutralCardProvider, alias: string | null) => {
      try {
        const actionOwner = getDataOwnerGeneration();
        const requestedAtRevision = ++viewRevisionRef.current;
        const res = await hookControl.setProviderDefaultWorkspace(
          provider,
          alias,
        );
        if (viewRevisionRef.current === requestedAtRevision) applyView(res.hook, actionOwner);
      } catch (err) {
        toast.error(
          extractIpcError(err)?.message ?? t('settings.remoteControl.hook.toast.saveFailed'),
        );
      }
    },
    [applyView, t],
  );

  const handleLifecycleAnnouncementToggle = useCallback(
    (enabled: boolean) => {
      runHookAction(() => hookControl.setLifecycleAnnouncement(enabled), {
        localizedErrorOnly: true,
      });
    },
    [runHookAction],
  );

  const { confirm } = useConfirmDialog();
  const installPromptShownRef = useRef(false);
  const awaitingInstall =
    hook !== null &&
    hook.enabled &&
    hook.binding?.state === 'failed' &&
    hook.binding?.reason === HOOK_BIND_REASON_NOT_INSTALLED;
  const awaitingInstallRef = useRef(false);
  awaitingInstallRef.current = awaitingInstall;
  const installUrl =
    hook?.binding?.installUrl ?? (hook !== null ? slackHookInstallUrl(hook.url) : null);
  const installTargetKey = JSON.stringify({
    multiUi,
    pendingTeamId: hook?.pendingBind?.teamId ?? null,
    slackUserId: hook?.binding?.slackUserId ?? null,
  });
  const installDecisionRef = useRef({ installUrl, multiUi, targetKey: installTargetKey });
  installDecisionRef.current = { installUrl, multiUi, targetKey: installTargetKey };
  const installPromptGenerationRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    if (!awaitingInstall) {
      installPromptGenerationRef.current += 1;
      installPromptShownRef.current = false;
      return;
    }
    if (installPromptShownRef.current) return;
    installPromptShownRef.current = true;
    void (async () => {
      const promptGeneration = ++installPromptGenerationRef.current;
      const targetKey = installDecisionRef.current.targetKey;
      const ok = await confirm({
        title: t('settings.remoteControl.hook.notInstalled.confirmTitle'),
        description: t('settings.remoteControl.hook.notInstalled.confirmDescription'),
        confirmText: t('settings.remoteControl.hook.notInstalled.confirmInstall'),
        cancelText: t('settings.remoteControl.hook.notInstalled.confirmCancel'),
      });
      if (
        !mountedRef.current ||
        !awaitingInstallRef.current ||
        installPromptGenerationRef.current !== promptGeneration
      ) {
        return;
      }
      const decision = installDecisionRef.current;
      if (decision.targetKey !== targetKey) return;
      if (ok) {
        if (decision.installUrl) void window.electronAPI.openExternal(decision.installUrl);
      } else if (decision.multiUi) {
        runSlackAuthAction(
          () => hookControl.cancelPendingBind(),
          'settings.remoteControl.hook.toast.actionFailed',
        );
      } else {
        handleToggle(false);
      }
    })();
  }, [awaitingInstall, confirm, handleToggle, runSlackAuthAction, t]);

  const xBinding = hook?.x?.binding ?? null;
  const xConfirmedPrincipalId =
    xBinding !== null && xBinding.state === 'confirmed' ? xBinding.principalId : null;
  const promptedXPrincipalRef = useRef<string | null>(null);
  useEffect(() => {
    if (xConfirmedPrincipalId === null) {
      promptedXPrincipalRef.current = null;
      return;
    }
    if (promptedXPrincipalRef.current === xConfirmedPrincipalId) return;
    if (isXUsageAcknowledged(xConfirmedPrincipalId)) return;
    promptedXPrincipalRef.current = xConfirmedPrincipalId;
    void (async () => {
      const ok = await confirm({
        title: t('settings.remoteControl.hook.x.guide.ackTitle'),
        content: <XUsageGuide companion={!!hookRef.current?.x.companionBotId} />,
        confirmText: t('settings.remoteControl.hook.x.guide.ackConfirm'),
        showCancel: false,
        autoFocusConfirm: true,
        maxWidth: 520,
      });
      if (!ok) {
        if (promptedXPrincipalRef.current === xConfirmedPrincipalId) {
          promptedXPrincipalRef.current = null;
        }
        return;
      }
      acknowledgeXUsage(xConfirmedPrincipalId);
    })();
  }, [xConfirmedPrincipalId, confirm, t]);

  const projectPrefsState = useHookWorkspacePrefs();
  const existingTasks = useImExistingTasks();
  const [projectPending, setProjectPending] = useState(false);

  const changeProjects = async (action: () => Promise<{ hook: SlackHookView }>, failureKey: string) => {
    setProjectPending(true);
    try {
      const actionOwner = getDataOwnerGeneration();
      const requestedAtRevision = ++viewRevisionRef.current;
      const { hook: view } = await action();
      if (viewRevisionRef.current === requestedAtRevision) applyView(view, actionOwner);
      existingTasks.reload();
    } catch {
      toast.error(t(failureKey));
    } finally {
      setProjectPending(false);
    }
  };

  const addProject = (directory: string) =>
    changeProjects(() => hookControl.addProject(directory), 'settings.remoteControl.hook.toast.addProjectFailed');

  const handleAddProject = async () => {
    const res = await api.showOpenDirectoryDialog();
    if (res.canceled || !res.path) return;
    await addProject(res.path as string);
  };

  const handleRemoveProject = async (alias: string, directory: string, isDefault: boolean) => {
    const removeProject = hookControl.removeProject;
    if (!removeProject) return;
    const owner = getDataOwnerGeneration();
    const text = (key: string, options?: Record<string, unknown>) =>
      t(`settings.remoteControl.hook.removeProject.${key}`, options);
    const uses = existingTasks.projectUses.filter((use) => use.workspace === alias);
    const officialTasks = existingTasks.tasks.filter((task) => !task.personal && task.workspace === alias).length;
    const places = uses.slice(0, REMOVE_PROJECT_PLACES_MAX).map((use) => {
      const app = t(`settings.imBot.apps.${use.channel}`);
      if (use.scope === 'default') return text('ownBot', { app });
      return `${app} · ${use.scope === 'dm' ? t('settings.imBot.chats.dm.name') : use.name ?? text('unnamedChat')}`;
    }).join(t('bots.channels.handedOverSeparator'));
    const effects = [
      isDefault ? text('effectDefault', { chat: t('settings.tina.chat.title') }) : null,
      uses.length > REMOVE_PROJECT_PLACES_MAX
        ? text('effectChosenMore', { places, count: uses.length - REMOVE_PROJECT_PLACES_MAX })
        : uses.length > 0 ? text('effectChosen', { places }) : null,
      officialTasks > 0 ? text('effectTasks', { count: officialTasks }) : null,
      text('effectChats'),
    ].filter((line): line is string => line !== null);
    const ok = await confirm({
      title: text('title', { name: alias }),
      description: text(isTeammateProjectPath(directory) ? 'descriptionBuddy' : 'description'),
      content: (
        <ul className="flex list-disc flex-col gap-1.5 pl-4 text-13 leading-[1.5] text-[var(--text-secondary)]">
          {effects.map((line) => <li key={line} className="[overflow-wrap:anywhere]">{line}</li>)}
        </ul>
      ),
      describeContent: true,
      confirmText: text('confirm'),
      cancelText: text('cancel'),
    });
    if (!ok || !isDataOwnerGenerationCurrent(owner)) return;
    await changeProjects(() => removeProject(directory), 'settings.remoteControl.hook.toast.removeProjectFailed');
  };

  const handleCopyLink = async () => {
    const url = hook?.binding?.authorizeUrl;
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      toast.success(t('settings.remoteControl.hook.binding.copied'));
    } catch {
    }
  };

  const handleCopyInstallLink = async () => {
    if (installUrl === null) return;
    try {
      await navigator.clipboard.writeText(installUrl);
      toast.success(t('settings.remoteControl.hook.binding.copied'));
    } catch {
    }
  };

  const handleProviderToggle = (provider: NeutralCardProvider, enabled: boolean) => {
    if (enabled) setExpandedCard(provider);
    runHookAction(() => hookControl.setProviderEnabled(provider, enabled));
  };

  const handleProviderOpen = (
    provider: NeutralCardProvider,
    action: 'connect' | 'provider' | 'add-to-group',
    scopeId?: string,
  ) => {
    void (scopeId
      ? hookControl.openProviderAction(provider, action, scopeId)
      : hookControl.openProviderAction(provider, action))
      .catch((err: unknown) => {
        toast.error(
          extractIpcError(err)?.message ?? t('settings.remoteControl.hook.toast.actionFailed'),
        );
      });
  };

  const handleCopyProviderLink = async (provider: NeutralCardProvider) => {
    const url = hook?.[provider].binding?.connectUrl;
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      toast.success(t('settings.remoteControl.hook.binding.copied'));
    } catch {
      toast.error(t('settings.remoteControl.hook.toast.actionFailed'));
    }
  };

  const handleCopyBindCode = async (provider: 'feishu' | 'discord' | 'wecom' | 'dingtalk' | 'taptap') => {
    const code = (hook?.[provider] as ProviderHookView | undefined)?.binding?.bindCode;
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      toast.success(t(`settings.remoteControl.hook.${provider}.bindCode.copied`));
    } catch {
      toast.error(t('settings.remoteControl.hook.toast.actionFailed'));
    }
  };

  const [confirmingAttempt, setConfirmingAttempt] = useState<string | null>(null);
  useEffect(() => {
    if (confirmingAttempt === null) return;
    const timer = window.setTimeout(() => setConfirmingAttempt(null), LINK_CONFIRM_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [confirmingAttempt]);
  const confirmTaptapLink = (attemptId: string, principalId: string) => {
    const providerBindConfirm = hookControl.providerBindConfirm;
    if (!providerBindConfirm) return;
    setConfirmingAttempt(attemptId);
    runHookAction(() => providerBindConfirm('taptap', attemptId, principalId).catch((err: unknown) => {
      setConfirmingAttempt(null);
      throw err;
    }));
  };

  const [orgConnectProvider, setOrgConnectProvider] = useState<OrgImConnectProvider | null>(null);
  const orgConnectStepRef = useRef<{ provider: OrgImConnectProvider; step: OrgImConnectStep } | null>(null);
  useEffect(() => {
    orgConnectStepRef.current = null;
    if (deviceId !== null) {
      setOrgConnectProvider(null);
      return;
    }
    const sync = () => {
      const provider = ORG_IM_CONNECT_PROVIDERS.find((candidate) => hasOrgImConnectIntent(candidate));
      if (!provider) {
        orgConnectStepRef.current = null;
        setOrgConnectProvider(null);
        return;
      }
      setExpandedCard(provider);
      setOrgConnectProvider(provider);
    };
    sync();
    return subscribeOrgImConnectIntent(sync);
  }, [deviceId, owner]);
  useEffect(() => {
    if (deviceId !== null || orgConnectProvider === null || hook === null) return;
    const provider = orgConnectProvider;
    const intentOwner = owner;
    const finish = () => {
      clearOrgImConnectIntent(provider, intentOwner);
      if (mountedRef.current && getDataOwnerGeneration() === intentOwner) {
        orgConnectStepRef.current = null;
        setOrgConnectProvider(null);
      }
    };
    const view = hook[provider] as ProviderHookView | undefined;
    if (!view || !hasOrgImConnectIntent(provider) || getDataOwnerGeneration() !== intentOwner) {
      finish();
      return;
    }
    const step = nextOrgImConnectStep(view);
    if (step === 'done') {
      finish();
      return;
    }
    if (step === 'copy') {
      const code = view.binding?.bindCode;
      finish();
      if (code) {
        void navigator.clipboard.writeText(code)
          .then(() => {
            if (mountedRef.current && getDataOwnerGeneration() === intentOwner) {
              toast.success(t(`settings.remoteControl.hook.${provider}.bindCode.copied`));
            }
          })
          .catch(() => {});
      }
      return;
    }
    if (step === 'wait' || (orgConnectStepRef.current?.provider === provider && orgConnectStepRef.current.step === step)) return;
    orgConnectStepRef.current = { provider, step };
    const requestedAtRevision = ++viewRevisionRef.current;
    void (step === 'enable'
      ? hookControl.setProviderEnabled(provider, true)
      : hookControl.providerBindStart(provider))
      .then((res) => {
        if (
          mountedRef.current &&
          viewRevisionRef.current === requestedAtRevision &&
          getDataOwnerGeneration() === intentOwner
        ) {
          applyView(res.hook, intentOwner);
        }
      })
      .catch((err: unknown) => {
        finish();
        if (!mountedRef.current || getDataOwnerGeneration() !== intentOwner) return;
        toast.error(extractIpcError(err)?.message ?? t('settings.remoteControl.hook.toast.actionFailed'));
      });
  }, [deviceId, orgConnectProvider, hook, hookControl, applyView, owner, t]);

  const handleProviderUnlink = async (provider: NeutralCardProvider, selectedBindingId?: string) => {
    const targetBindingId = selectedBindingId ?? (
      hook?.[provider].binding?.state === 'confirmed' ? hook[provider].binding.bindingId : null);
    if (targetBindingId === null) return;
    const ok = await confirm({
      title: t(`settings.remoteControl.hook.${provider}.unlinkConfirmTitle`),
      description: t(`settings.remoteControl.hook.${provider}.unlinkConfirmDescription`),
      confirmText: t(`settings.remoteControl.hook.${provider}.unlink`),
      cancelText: t('settings.remoteControl.hook.notInstalled.confirmCancel'),
    });
    const currentView = hookRef.current?.[provider];
    const currentBinding = selectedBindingId === undefined ? currentView?.binding
      : currentView?.bindings?.find((row) => row.bindingId === selectedBindingId);
    if (
      !ok ||
      !mountedRef.current ||
      currentBinding?.state !== 'confirmed' ||
      currentBinding.bindingId !== targetBindingId
    ) {
      return;
    }
    if (provider === 'feishu' && selectingWorkingBindingId.current === targetBindingId) {
      selectingWorkingBindingId.current = null;
      ++workingSelectionSequence.current;
      setSelectingWorkingDevice(false);
    }
    runHookAction(() => selectedBindingId === undefined
      ? hookControl.providerBindRevoke(provider)
      : hookControl.providerBindRevoke(provider, selectedBindingId));
  };

  const handleRemoveBinding = async (b: HookTeamBindingView) => {
    const target = {
      teamId: b.teamId,
      slackUserId: b.slackUserId,
      displaced: b.displaced,
      communicationsEnabled: b.communicationsEnabled,
      serverSlackCommunications: hook?.serverSlackCommunications,
    };
    const teamLabel = b.teamName ?? b.teamId;
    const ok = await confirm({
      title: t('settings.remoteControl.hook.multi.removeConfirmTitle', { team: teamLabel }),
      description: b.displaced
        ? t(hook?.serverSlackCommunications
            ? 'settings.remoteControl.hook.multi.removeCommunicationsConfirmDescription'
            : 'settings.remoteControl.hook.multi.removeDisplacedConfirmDescription')
        : t('settings.remoteControl.hook.multi.removeConfirmDescription', { team: teamLabel }),
      confirmText: t('settings.remoteControl.hook.multi.removeConfirm'),
      cancelText: t('settings.remoteControl.hook.notInstalled.confirmCancel'),
    });
    const currentHook = hookRef.current;
    const stillSameBinding =
      currentHook?.serverSlackCommunications === target.serverSlackCommunications &&
      currentHook?.bindings.some(
        (current) =>
          current.teamId === target.teamId &&
          current.slackUserId === target.slackUserId &&
          current.displaced === target.displaced &&
          current.communicationsEnabled === target.communicationsEnabled,
      );
    if (!ok || !mountedRef.current || !stillSameBinding) return;
    runHookAction(() => hookControl.revokeTeam(target.teamId));
  };

  const pendingSummaryRef = useRef<OfficialImSummary | null>(null);
  const reportedSummaryRef = useRef('');
  useEffect(() => {
    const summary = pendingSummaryRef.current;
    if (!summary || !onSummary) return;
    const key = JSON.stringify(summary);
    if (key === reportedSummaryRef.current) return;
    reportedSummaryRef.current = key;
    onSummary(summary);
  });

  if (hook === null) return null;

  const bindingState = hook.binding?.state ?? 'none';
  const toggleChecked = multiUi
    ? hook.enabled && (activeTeams.length > 0 || communicationTeams.length > 0)
    : hook.enabled && hook.binding?.state === 'confirmed';
  const toggleInProgress = hook.enabled && !toggleChecked;
  const isNotInstalled =
    bindingState === 'failed' && hook.binding?.reason === HOOK_BIND_REASON_NOT_INSTALLED;
  const isBindingFailure =
    bindingState === 'denied' ||
    bindingState === 'expired' ||
    bindingState === 'failed' ||
    bindingState === 'revoked';
  const bindingLabel = multiUi
    ? activeTeams.length === 1 && pendingIssueCount === 0
      ? t('settings.remoteControl.hook.statusBoundTeam', {
          name: activeTeams[0].slackUserName ?? activeTeams[0].slackUserId,
          team: activeTeams[0].teamName ?? activeTeams[0].teamId,
        })
      : activeTeams.length > 0
        ? `${t('settings.remoteControl.hook.multi.statusWorkspaces', { count: activeTeams.length })}${
            pendingIssueCount > 0
              ? t('settings.remoteControl.hook.multi.statusPendingSuffix', {
                  count: pendingIssueCount,
                })
              : ''
          }`
        : hook.pendingBind?.state === 'pending'
          ? t('settings.remoteControl.hook.authorizing')
          : isNotInstalled
            ? t('settings.remoteControl.hook.notInstalled.status')
            : communicationTeams.length > 0
              ? t(communicationTeams.some((b) => b.communicationsEnabled)
                  ? 'settings.remoteControl.hook.multi.communicationsActive'
                  : 'settings.remoteControl.hook.multi.communicationsInactive')
              : t('settings.remoteControl.hook.statusUnbound')
    : bindingState === 'confirmed'
      ? hook.binding?.teamName
        ? t('settings.remoteControl.hook.statusBoundTeam', {
            name: hook.binding?.slackUserName ?? hook.binding?.slackUserId ?? '',
            team: hook.binding.teamName,
          })
        : t('settings.remoteControl.hook.statusBound', {
            name: hook.binding?.slackUserName ?? hook.binding?.slackUserId ?? '',
          })
      : bindingState === 'pending'
        ? t('settings.remoteControl.hook.authorizing')
        : isNotInstalled
          ? t('settings.remoteControl.hook.notInstalled.status')
          : t('settings.remoteControl.hook.statusUnbound');
  const slackBindingSummary =
    !hook.enabled && multiUi && hook.bindings.length > 0
      ? t('settings.remoteControl.hook.multi.statusOffKept', { count: hook.bindings.length })
      : bindingLabel;
  const slackSummary = t('settings.remoteControl.hook.accountStatus', {
    status: slackBindingSummary ?? t('settings.remoteControl.hook.statusUnbound'),
  });
  const errorText =
    hook.lastError === 'not logged in'
      ? t('settings.remoteControl.hook.loginRequired')
      : hook.lastError;
  const connectionBadge = (
    status: SlackHookView['status'],
    linked: boolean,
    linking: boolean,
    unboundLabel: string,
  ): { tone: ChannelBadgeTone; label: string } => {
    if (status === 'connected' && !linked) {
      return linking
        ? { tone: 'progress', label: t('settings.remoteControl.hook.authorizing') }
        : { tone: 'attention', label: unboundLabel };
    }
    return {
      tone: transportBadgeTone(status),
      label: t(`settings.remoteControl.hook.status.${status}`),
    };
  };
  const slackBadge = connectionBadge(
    hook.enabled ? hook.status : 'disabled',
    toggleChecked,
    hook.enabled && (bindingState === 'pending' || hook.pendingBind?.state === 'pending'),
    t(isNotInstalled
      ? 'settings.remoteControl.hook.notInstalled.status'
      : 'settings.remoteControl.hook.statusUnbound'),
  );
  const providerCardState = (provider: NeutralCardProvider, view: ProviderHookView) => {
    const binding = view.binding;
    const actions = binding?.actions ?? [];
    const state = binding?.state ?? 'none';
    const visible = isProviderCardVisible(view);
    const confirmed = state === 'confirmed';
    const inProgress = view.enabled && (state === 'pending' || state === 'awaiting_confirmation');
    const canStartLink =
      (view.multiBindAvailable === true && state === 'confirmed') ||
      state === 'none' ||
      ((state === 'failed' ||
        state === 'denied' ||
        state === 'expired' ||
        state === 'revoked' ||
        state === 'superseded') &&
        actions.includes('retry'));
    const toggleChecked = view.enabled;
    const badge: { tone: ChannelBadgeTone; label: string } = !view.enabled
      ? { tone: 'attention', label: t(`settings.remoteControl.hook.${provider}.status.disabled`) }
      : view.status === 'error'
        ? { tone: 'error', label: t('settings.remoteControl.hook.status.error') }
        : view.capabilityPending
          ? {
              tone: 'progress',
              label: t(`settings.remoteControl.hook.${provider}.status.checking`),
            }
          : !view.available
            ? {
                tone: 'attention',
                label: t(
                  provider === 'feishu' && personalAccount
                    ? 'settings.remoteControl.hook.feishu.status.unavailablePersonal'
                    : `settings.remoteControl.hook.${provider}.status.unavailable`,
                ),
              }
            : connectionBadge(
                view.status, confirmed || (view.multiBindAvailable === true && (view.bindings?.length ?? 0) > 0), inProgress,
                t(`settings.remoteControl.hook.${provider}.status.none`),
              );
    const linkedAccounts = provider === 'feishu' && view.applications?.length ? view.bindings ?? [] : [];
    const linkedBots = new Set(linkedAccounts.map((account) => account.scopeId)).size;
    const bindingLine = view.enabled && view.available && linkedBots > 0
      ? t('settings.remoteControl.hook.feishu.linkedBotsSummary', { bots: linkedBots, accounts: linkedAccounts.length })
      : view.enabled && view.multiBindAvailable && (view.bindings?.length ?? 0) > 0 && state === 'confirmed'
      ? t('settings.remoteControl.hook.feishu.linkedAccounts', { count: view.bindings!.length })
      : view.enabled && view.available && !view.capabilityPending && view.status === 'connected' &&
      state !== 'none' && state !== 'revoked'
        ? confirmed
          ? t(`settings.remoteControl.hook.${provider}.status.confirmed`, {
              user: binding?.principalName ?? binding?.principalId ?? '',
              bot: binding?.scopeName ?? '',
            })
          : provider === 'feishu' &&
              state === 'superseded' &&
              binding?.reason === HOOK_BIND_REASON_APP_CHANGED
            ?
              t('settings.remoteControl.hook.feishu.status.appChanged')
            : provider === 'wecom' && state === 'failed' && binding?.reason === HOOK_BIND_REASON_WECOM_BOT_NOT_CONFIGURED
              ? t(personalAccount
                ? 'settings.remoteControl.hook.wecom.status.personalAccount'
                : 'settings.remoteControl.hook.wecom.status.botNotConfigured')
              : provider === 'dingtalk' && state === 'failed' &&
                  binding?.reason === HOOK_BIND_REASON_DINGTALK_BOT_NOT_CONFIGURED
                ? t(personalAccount
                  ? 'settings.remoteControl.hook.dingtalk.status.personalAccount'
                  : 'settings.remoteControl.hook.dingtalk.status.botNotConfigured')
                : provider === 'taptap' && state === 'failed' && binding?.reason === HOOK_BIND_REASON_TAPTAP_CODE_CONTESTED
                  ? t('settings.remoteControl.hook.taptap.status.codeContested')
                  : t(`settings.remoteControl.hook.${provider}.status.${state}`)
        : null;
    const errorText =
      view.lastError === 'not logged in'
        ? t('settings.remoteControl.hook.loginRequired')
        : view.lastError;
    return {
      binding,
      actions,
      state,
      visible,
      confirmed,
      inProgress,
      canStartLink,
      toggleChecked,
      badge,
      bindingLine,
      errorText,
    };
  };
  const workdirCount = Object.keys(hook.workspaces).length;
  const hasActiveSlackBinding = multiUi
    ? activeTeams.length > 0
    : hook.binding?.state === 'confirmed';

  const discordView = hook.discord as ProviderHookView | undefined;
  const wecomView = hook.wecom as ProviderHookView | undefined;
  const dingtalkView = hook.dingtalk as ProviderHookView | undefined;
  const taptapView = hook.taptap as ProviderHookView | undefined;
  const projectsDefaultApplies =
    hook.telegram.enabled || hook.feishu.enabled || discordView?.enabled === true || wecomView?.enabled === true ||
    dingtalkView?.enabled === true || taptapView?.enabled === true || (hook.x.enabled && !hook.x.companionBotId);
  const pluginsShareProjects = !companion && imPlugins.length > 0;
  const projectsSectionVisible = !companion && (hook.enabled || projectsDefaultApplies || pluginsShareProjects);
  const tablePicksDefault = projectsDefaultApplies && show !== 'projects';
  const sharedDefaultWorkspace =
    hook.feishu.defaultWorkspace ?? hook.telegram.defaultWorkspace ?? hook.x.defaultWorkspace ??
    discordView?.defaultWorkspace ?? wecomView?.defaultWorkspace ?? dingtalkView?.defaultWorkspace ??
    taptapView?.defaultWorkspace ?? null;
  const setSharedDefaultWorkspace = (alias: string | null) =>
    void setProviderDefaultWorkspace('feishu', alias);

  const renderOfficialProjectRow = () => {
    const label = t('settings.imBot.rows.project');
    const current = sharedDefaultWorkspace ?? HOOK_CHAT_WORKSPACE_ALIAS;
    const options = [
      { value: HOOK_CHAT_WORKSPACE_ALIAS, label: t('settings.imBot.rows.projectDialogue') },
      ...Object.keys(hook.workspaces).map((name) => ({ value: name, label: name })),
    ];
    const effectiveModel = projectPrefsState.prefsFor(current).model;
    const displayName = sharedDefaultWorkspace ?? t('settings.tina.chat.title');
    const modelSummary = effectiveModel
      ? (effectiveModel === PLUGIN_ENGINE_DEFAULT_MODEL ? t('newChat.pluginEngines.defaultModel') : effectiveModel)
      : t('settings.imBot.rows.projectModelFollow', { name: displayName });
    return (
      <>
        <SettingsRow
          wrap
          title={label}
          hint={t(sharedDefaultWorkspace ? 'settings.imBot.rows.officialProjectHint' : 'settings.imBot.rows.officialProjectDialogueHint')}
          trailing={<Select data-setting-id={imBotSettings.cindy.id} label={label} value={current} options={options} width="sm"
            onValueChange={(value) => setSharedDefaultWorkspace(value === HOOK_CHAT_WORKSPACE_ALIAS ? null : value)} />}
        />
        <ImProjectModelLinkRow summary={modelSummary} settingId={imBotSettings.cindy.id} />
      </>
    );
  };
  const officialDefaultFullAccess = () =>
    projectPrefsState.editable &&
    (projectPrefsState.prefsFor(sharedDefaultWorkspace ?? HOOK_CHAT_WORKSPACE_ALIAS).permissionMode ?? HOOK_DEFAULT_PERMISSION_MODE) ===
      HOOK_DEFAULT_PERMISSION_MODE;

  const sharedSettingsPointer = (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-[var(--border-default)] pt-3 text-12 leading-[1.45] text-[var(--text-secondary)]">
      <span>{t('settings.remoteControl.hook.form.sharedSettingsPointer')}</span>
      <Button
        data-settings-search-action="Scroll to the shared projects and models settings"
        variant="secondary"
        size="xs"
        compact
        type="button"
        onClick={() => projectsSectionRef.current?.scrollIntoView({ block: 'start' })}
      >
        {t('settings.remoteControl.hook.form.sharedSettingsPointerAction')}
      </Button>
    </div>
  );

  const projectsRemovable = hook.removedProjects !== undefined && typeof hookControl.removeProject === 'function';
  const removedProjects = Object.entries(hook.removedProjects ?? {});

  const renderProjectRow = (alias: string, title: string, hint: string, selected: boolean, onSelect: () => void, onRemove?: () => void) => (
    <SettingsRow
      key={alias}
      wrap
      lead={
        tablePicksDefault ? (
          <DefaultWorkspaceRadio
            selected={selected}
            label={t('settings.remoteControl.hook.form.defaultWorkspaceRadioAria', { name: title })}
            onSelect={onSelect}
          />
        ) : undefined
      }
      title={
        <span data-setting-id={imBotSettings.cindy.id} title={title} className={cn(onRemove && '[@container(max-width:711px)]:inline-block [@container(max-width:711px)]:pr-8')}>
          {title}
        </span>
      }
      tag={
        tablePicksDefault && selected
          ? t('settings.remoteControl.hook.form.defaultProjectTag')
          : undefined
      }
      hint={
        <>
          <span className={cn('line-clamp-2 [overflow-wrap:anywhere]', onRemove && '[@container(max-width:711px)]:pr-8')} title={hint}>
            {hint}
          </span>
          <ImExistingTasksNote state={existingTasks} covers={(task) => task.workspace === alias} className="mt-1.5 block" />
        </>
      }
      trailing={
        <div className="flex min-w-0 max-w-[600px] flex-[2_1_440px] items-center gap-2 [@container(max-width:711px)]:max-w-none [@container(max-width:711px)]:basis-full">
          <div className="min-w-0 flex-1">
            <WorkspacePrefsEditor alias={alias} state={projectPrefsState} />
          </div>
          {onRemove ? (
            <button
              type="button"
              data-settings-search-action="Remove this project from the IM project list"
              title={t('settings.remoteControl.hook.removeProject.confirm')}
              aria-label={t('settings.remoteControl.hook.removeProject.aria', { name: title })}
              disabled={projectPending}
              onClick={onRemove}
              className="flex size-8 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] [@container(max-width:711px)]:absolute [@container(max-width:711px)]:right-2 [@container(max-width:711px)]:top-2.5 outline-none transition-colors duration-[var(--motion-fast)] enabled:hover:bg-[var(--surface-hover)] enabled:hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:opacity-60"
            >
              <X size={14} aria-hidden />
            </button>
          ) : projectsRemovable ? <span aria-hidden className="size-8 shrink-0 [@container(max-width:711px)]:hidden" /> : null}
        </div>
      }
    />
  );

  const renderProjectsSection = () => {
    const defaultAlias = sharedDefaultWorkspace ?? HOOK_CHAT_WORKSPACE_ALIAS;
    const defaultFullAccess =
      tablePicksDefault &&
      projectPrefsState.editable &&
      (projectPrefsState.prefsFor(defaultAlias).permissionMode ?? HOOK_DEFAULT_PERMISSION_MODE) ===
        HOOK_DEFAULT_PERMISSION_MODE;
    return (
      <section
        ref={projectsSectionRef}
        data-im-projects=""
        aria-labelledby={show === 'projects' ? undefined : 'cindy-im-projects-heading'}
        aria-label={show === 'projects' ? t('settings.imBot.list.projects') : undefined}
        className="mt-3 flex scroll-mt-4 flex-col gap-3.5"
      >
        {show === 'projects' ? null : <div className="flex flex-col gap-1">
          <h4
            id="cindy-im-projects-heading"
            className="text-13 font-medium leading-[1.5] text-[var(--settings-section-title)]"
          >
            {t('settings.remoteControl.hook.form.workspacesCardTitle')}
            <span className="ml-1.5 font-normal text-[var(--text-tertiary)]">
              {t('settings.remoteControl.hook.form.workspacesBoundCount', { count: workdirCount })}
            </span>
          </h4>
          <p className="text-12 leading-[1.45] text-[var(--settings-section-desc)]">
            {t(pluginsShareProjects
              ? 'settings.remoteControl.hook.form.workspacesCardDescriptionWithPlugins'
              : 'settings.remoteControl.hook.form.workspacesCardDescription')}
          </p>
        </div>}
        {projectPrefsState.hint !== null && (
          <div className={cn('flex items-center gap-2', SETTINGS_HINT)}>
            <span>{projectPrefsState.hint}</span>
            {projectPrefsState.retry !== null && (
              <Button data-settings-search-action="Retry loading channel preferences" variant="secondary" size="xs" compact type="button" onClick={projectPrefsState.retry}>
                {t('settings.tina.prefs.retry')}
              </Button>
            )}
          </div>
        )}
        <SettingsCard
          className="[container-type:inline-size]"
          {...(tablePicksDefault
            ? {
                role: 'radiogroup',
                'aria-label': t('settings.remoteControl.hook.form.defaultWorkspaceAria'),
                onKeyDown: handleRadioGroupKeyDown,
              }
            : {})}
        >
          {renderProjectRow(
            HOOK_CHAT_WORKSPACE_ALIAS,
            t('settings.tina.chat.title'),
            t('settings.tina.chat.description'),
            sharedDefaultWorkspace === null,
            () => setSharedDefaultWorkspace(null),
          )}
          {Object.entries(hook.workspaces).map(([name, dir]) =>
            renderProjectRow(name, name, dir, sharedDefaultWorkspace === name, () =>
              setSharedDefaultWorkspace(name),
              projectsRemovable
                ? () => void handleRemoveProject(name, dir, projectsDefaultApplies && sharedDefaultWorkspace === name)
                : undefined,
            ),
          )}
        </SettingsCard>
        {tablePicksDefault ? (
          <p className={SETTINGS_HINT}>{t('settings.remoteControl.hook.form.defaultWorkspaceRowHint')}</p>
        ) : null}
        {defaultFullAccess ? (
          <p className="flex gap-1.5 text-12 leading-[1.4] text-[var(--text-secondary)]">
            <AlertTriangle size={14} aria-hidden className="mt-px shrink-0 text-[var(--warning-fg)]" />
            <span>
              {t('settings.remoteControl.hook.form.defaultProjectFullAccessWarning', {
                name: sharedDefaultWorkspace ?? t('settings.tina.chat.title'),
              })}
            </span>
          </p>
        ) : null}
        <Button data-setting-id={imBotSettings.cindy.id}
          variant="secondary"
          size="sm"
          compact
          type="button"
          disabled={projectPending}
          onClick={() => void handleAddProject()}
          className="w-fit"
        >
          <Plus size={12} />
          {t('settings.remoteControl.hook.form.addProject')}
        </Button>
        {removedProjects.length > 0 ? (
          <RemovedProjects projects={removedProjects} pending={projectPending} onRestore={(directory) => void addProject(directory)} />
        ) : null}
      </section>
    );
  };

  const setXCompanion = async (botId: string | null, expectedBotId: string | null) => {
    const actionOwner = getDataOwnerGeneration();
    const requestedAtRevision = ++viewRevisionRef.current;
    const result = await hookControl.setXCompanion(botId, expectedBotId);
    if (viewRevisionRef.current === requestedAtRevision) applyView(result.hook, actionOwner);
  };
  const removeXCompanion = async () => {
    if (companionPending) return;
    const previous = hookRef.current?.x.companionBotId ?? null;
    if (!previous) return;
    setCompanionPending(true);
    try {
      const ok = await confirm({
        title: t('bots.channels.officialX.removeTitle', { name: undefined }),
        description: t('bots.channels.officialX.removeBody', { name: undefined }),
        confirmText: t('bots.channels.officialX.remove'),
      });
      if (!ok) return;
      await setXCompanion(null, previous);
    } catch {
      toast.error(t('settings.remoteControl.hook.toast.actionFailed'));
    } finally {
      setCompanionPending(false);
    }
  };

  const workingDeviceHint = (account: ProviderBindingView) => <span className="block break-words text-12 leading-[1.4] text-[var(--text-secondary)]">
    {account.workingDevice
      ? t('settings.remoteControl.hook.feishu.workingDeviceLabel', { name: account.workingDevice.name ?? t('settings.remoteControl.hook.feishu.workingDeviceUnnamed') })
      : t('settings.remoteControl.hook.feishu.workingDeviceUnknown')}
    {account.workingDevice?.isCurrent ? <span className="ml-1.5 text-[var(--text-tertiary)]">· {t('settings.remoteControl.hook.feishu.workingDeviceThisComputer')}</span> : null}
  </span>;

  const renderFeishuAccount = (account: ProviderBindingView, view: ProviderHookView, showTenantName = true) => <SettingsRow key={account.bindingId} wrap
    data-setting-id={imBotSettings.cindyFeishuWorkingDevice.id}
    title={account.principalName ?? account.principalId}
    hint={<>
      {showTenantName && account.tenantName ? <span className="block break-words">{t('settings.remoteControl.hook.feishu.connectionTenant', { tenant: account.tenantName })}</span> : null}
      {workingDeviceHint(account)}
    </>}
    trailing={<div className="flex flex-wrap items-center gap-2">
      {account.actions.includes('select_device') && account.workingDevice?.isCurrent !== true ? <Button variant="secondary" size="xs" compact type="button"
        data-setting-id={imBotSettings.cindyFeishuWorkingDevice.id}
        disabled={selectingWorkingDevice || !view.enabled || !view.available || view.status !== 'connected'}
        onClick={() => void selectWorkingDevice(account.bindingId!)}>{t('settings.remoteControl.hook.feishu.setWorkingDevice')}</Button> : null}
      {account.actions.includes('revoke') ? <Button variant="secondary" tone="quiet" size="xs" compact type="button"
        data-settings-search-action="Unlink this bot account"
        disabled={!view.enabled || !view.available || view.status !== 'connected'}
        onClick={() => void handleProviderUnlink('feishu', account.bindingId!)}>{t('settings.remoteControl.hook.feishu.unlink')}</Button> : null}
    </div>} />;

  const renderFeishuGroupSettings = (view: ProviderHookView, appId: string, searchTarget: boolean) =>
    view.feishuGroupSettingsAvailable && hookControl.listFeishuGroups && hookControl.setFeishuGroupSettings ? (
      <FeishuGroupSettingsPanel
        key={appId}
        appId={appId}
        settings={view.feishuGroupSettings?.[appId]}
        searchTarget={searchTarget}
        activation={entry?.id === imBotSettings.cindyFeishuGroupSettings.id ? activation : undefined}
        listGroups={hookControl.listFeishuGroups}
        save={hookControl.setFeishuGroupSettings}
        onSaved={(nextView) => applyPushedView(nextView, owner)}
      />
    ) : null;

  const renderFeishuApplications = (view: ProviderHookView) => {
    const busy = view.binding?.state === 'pending' || view.binding?.state === 'awaiting_confirmation';
    return <div id={imBotSettings.cindyFeishuWorkingDevice.targetId} className="flex flex-col gap-3">
      {view.applications!.length > 0 ? <div className="flex flex-col gap-1.5">
        <span className="text-12 font-medium text-[var(--text-secondary)]">{t('settings.remoteControl.hook.feishu.bridgeTitle')}</span>
        <span className="text-11 leading-relaxed text-[var(--text-tertiary)]">{t('settings.remoteControl.hook.feishu.bridgeDescription')}</span>
      </div> : null}
      {!view.enabled || view.applications!.length === 0 ? <p className="text-11 leading-relaxed text-[var(--text-tertiary)]">{t(!view.enabled ? 'settings.remoteControl.hook.feishu.disabledHint' : personalAccount ? 'settings.remoteControl.hook.feishu.unavailableHintPersonal' : 'settings.remoteControl.hook.feishu.unavailableHint')}</p> : null}
      {view.applications!.length > 0 && view.enabled && view.available && view.status === 'connected' && !busy && (view.bindings?.length ?? 0) === 0
        ? <p className="text-11 leading-relaxed text-[var(--text-secondary)]">{t('settings.remoteControl.hook.feishu.chooseBot')}</p> : null}
      {view.applications!.map((app: FeishuAppView) => {
        const tenantName = app.appType === 'self_built' ? app.tenantName?.trim() : null;
        const accounts = (view.bindings ?? []).filter((row) => row.scopeId === app.appId);
        const own = view.binding?.scopeId === app.appId ? view.binding : accounts[0] ?? null;
        const state = providerCardState('feishu', { ...view, binding: own, bindings: accounts, multiBindAvailable: app.appType === 'store' && view.multiBindAvailable === true });
        const active = busy && view.binding?.scopeId === app.appId;
        const failed = own && ['failed', 'denied', 'expired', 'superseded'].includes(own.state);
        const badge = !view.enabled || !view.available || view.status !== 'connected' || view.capabilityPending
          ? state.badge
          : active ? { tone: 'progress' as const, label: t('settings.remoteControl.hook.authorizing') }
          : failed ? { tone: 'error' as const, label: t(`settings.remoteControl.hook.feishu.status.${own.state}`) }
          : accounts.length > 0 ? { tone: 'ok' as const, label: t('settings.remoteControl.hook.feishu.linkedAccounts', { count: accounts.length }) }
          : { tone: 'attention' as const, label: t('settings.remoteControl.hook.feishu.status.none') };
        return <SettingsCard key={app.appId} role="group" aria-label={app.botName ?? t('settings.remoteControl.hook.feishu.botFallback')}>
          <SettingsRow wrap title={app.botName ?? t('settings.remoteControl.hook.feishu.botFallback')}
            trailing={<ChannelStatusBadge tone={badge.tone} label={badge.label} />}
            hint={<>
              <span>{t(`settings.remoteControl.hook.feishu.appType.${app.appType}`)}{tenantName ? ` · ${tenantName}` : ''}</span>
            </>} />
          {active && own?.bindCode ? <SettingsRow wrap
            title={<span className="font-mono tracking-wider">{own.bindCode}</span>}
            hint={t('settings.remoteControl.hook.feishu.bindCode.hint')}
            trailing={<Button variant="secondary" size="xs" compact type="button" data-settings-search-action="Copy the Feishu bind code"
              onClick={() => void handleCopyBindCode('feishu')}>{t('settings.remoteControl.hook.feishu.bindCode.copy')}</Button>} /> : null}
          <div className="flex flex-wrap items-center gap-2 px-4 pb-4">
              <Button variant={accounts.length > 0 ? "primary" : "secondary"} size="xs" compact type="button" data-settings-search-action="Open the channel connection or group setup link"
                disabled={!view.enabled || !view.available || view.status !== 'connected'}
                onClick={() => handleProviderOpen('feishu', 'provider', app.appId)}>{t('settings.remoteControl.hook.feishu.openBot')}</Button>
            {active ? <>
              {own?.actions.includes('open_connect_url') ? <Button variant="secondary" size="xs" compact type="button"
                data-settings-search-action="Open the channel connection or group setup link"
                onClick={() => handleProviderOpen('feishu', 'connect', app.appId)}>{t('settings.remoteControl.hook.feishu.openApp')}</Button> : null}
              {own?.actions.includes('copy_connect_url') ? <Button variant="secondary" size="xs" compact type="button"
                data-settings-search-action="Copy the channel connection link"
                onClick={() => void handleCopyProviderLink('feishu')}>{t('settings.remoteControl.hook.binding.copyLink')}</Button> : null}
              {own?.actions.includes('cancel') ? <Button variant="secondary" size="xs" compact type="button"
                data-settings-search-action="Start or cancel linking this bot account"
                onClick={() => runHookAction(() => hookControl.providerBindCancel('feishu'))}>{t('settings.remoteControl.hook.feishu.cancel')}</Button> : null}
            </> : <>
              {(app.appType === 'store' && view.multiBindAvailable) || accounts.length === 0 ? <Button variant={accounts.length === 0 ? 'primary' : 'secondary'} size="xs" compact type="button"
                data-settings-search-action="Start or cancel linking this bot account"
                disabled={busy || !view.enabled || !view.available || view.status !== 'connected'}
                onClick={() => runHookAction(() => hookControl.providerBindStart('feishu', app.appId))}>{t(`settings.remoteControl.hook.feishu.${accounts.length > 0 ? 'linkAnotherAccount' : 'connectBot'}`)}</Button> : null}
            </>}

          </div>
          {accounts.map((account) => renderFeishuAccount(account, view, app.appType === 'store'))}
          {accounts.length > 0 ? renderFeishuGroupSettings(view, app.appId,
            view.applications?.find(candidate => view.bindings?.some(row => row.scopeId === candidate.appId))?.appId === app.appId) : null}
        </SettingsCard>;
      })}
    </div>;
  };

  const renderBindCode = (
    provider: 'feishu' | 'discord' | 'wecom' | 'dingtalk' | 'taptap', binding: ProviderBindingView, actions: string[],
  ) => (
    <div className="flex flex-col gap-1.5 rounded-xl border border-[var(--border-default)] p-2.5">
      <span className="text-11 text-[var(--text-tertiary)]">
        {t(`settings.remoteControl.hook.${provider}.bindCode.label`)}
      </span>
      <div className="flex flex-wrap items-center gap-2">
        <span className="select-text font-mono text-16 font-medium tracking-wider text-[var(--text-primary)]">
          {binding.bindCode}
        </span>
        {actions.includes('copy_bind_code') ? (
          <Button
            data-settings-search-action="Copy the bot link code"
            variant="secondary"
            size="xs"
            compact
            type="button"
            onClick={() => void handleCopyBindCode(provider)}
          >
            {t(`settings.remoteControl.hook.${provider}.bindCode.copy`)}
          </Button>
        ) : null}
      </div>
      <span className="text-11 leading-relaxed text-[var(--text-tertiary)]">
        {t(`settings.remoteControl.hook.${provider}.bindCode.hint`)}
      </span>
    </div>
  );

  const renderTaptapAccount = (binding: ProviderBindingView) => (
    <div className="flex flex-col gap-1.5 rounded-xl border border-[var(--border-default)] p-2.5">
      <span className="text-11 text-[var(--text-tertiary)]">
        {t('settings.remoteControl.hook.taptap.account.label')}
      </span>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        {binding.principalName ? (
          <span className="min-w-0 select-text text-16 font-medium text-[var(--text-primary)] [overflow-wrap:anywhere]">
            {binding.principalName}
          </span>
        ) : null}
        <span className={cn(binding.principalName ? 'text-12 text-[var(--text-secondary)]' : 'text-16 font-medium text-[var(--text-primary)]')}>
          {t('settings.remoteControl.hook.taptap.account.id')}{' '}
          <span className="select-text font-mono">{binding.principalId}</span>
        </span>
      </div>
      <span className="text-11 leading-relaxed text-[var(--text-tertiary)]">
        {t('settings.remoteControl.hook.taptap.account.hint')}
      </span>
    </div>
  );

  const renderSlackCard = () => (
    <ImChannelSettingsCard
        id={imBotSettings.cindySlack.targetId}
        title={show ? t('settings.imBot.ways.official') : t('settings.tina.prefs.providerSlack')}
        description={t('settings.remoteControl.hook.slackDescription')}
        routeSummary={slackSummary}
        status={
          <ChannelStatusBadge
            tone={slackBadge.tone}
            label={slackBadge.label}
          />
        }
        headerAction={
          <Switch data-setting-id={imBotSettings.cindySlack.id}
            checked={toggleChecked}
            disabled={slackAuthActionPending}
            onCheckedChange={(next) => {
              handleToggle(toggleInProgress ? false : next);
            }}
            aria-label={t('settings.remoteControl.hook.toggleAria')}
          />
        }
        expanded={expandedCard === 'slack' || show === 'slack'}
        staticOpen={show === 'slack'}
        onToggle={() => toggleCard('slack')}
      >
        <div className="flex flex-col gap-2">
          {hook.status === 'error' && errorText ? (
            <span className="text-11 leading-relaxed text-[var(--error-fg)]">{errorText}</span>
          ) : hook.status === 'standby' ? (
            <span className="text-11 leading-relaxed text-[var(--text-tertiary)]">
              {t('settings.remoteControl.hook.standbyHint')}
            </span>
          ) : null}

          {!hook.enabled ? (
            <span className="text-11 leading-relaxed text-[var(--text-tertiary)]">
              {t('settings.remoteControl.hook.slackDisabledHint')}
            </span>
          ) : null}

          <span className="text-11 leading-relaxed text-[var(--text-tertiary)]">
            {t('settings.remoteControl.hook.slackPluginHint')}
          </span>

          {hook.enabled && !multiUi && bindingState === 'pending' && hook.binding?.authorizeUrl ? (
            <div className="flex items-center gap-2 rounded-xl border border-dashed border-[var(--border-default)] px-2.5 py-2">
              <span className="min-w-0 flex-1 truncate text-12 text-[var(--text-tertiary)]">
                {t('settings.remoteControl.hook.authorizing')}
              </span>
              <Button data-setting-id={imBotSettings.cindySlack.id} variant="secondary" size="xs" compact type="button" onClick={() => void handleCopyLink()}>
                {t('settings.remoteControl.hook.binding.copyLink')}
              </Button>
            </div>
          ) : null}

          {isNotInstalled && (!multiUi || !hook.enabled) ? (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 text-11 leading-relaxed text-[var(--error-fg)]">
                  {t('settings.remoteControl.hook.notInstalled.title')}
                </span>
                <Button data-setting-id={imBotSettings.cindySlack.id}
                  variant="secondary"
                  size="xs"
                  compact
                  type="button"
                  onClick={() => {
                    if (installUrl) void window.electronAPI.openExternal(installUrl);
                  }}
                >
                  {t('settings.remoteControl.hook.installApp')}
                </Button>
                <Button data-setting-id={imBotSettings.cindySlack.id}
                  variant="secondary"
                  size="xs"
                  compact
                  type="button"
                  onClick={() => void handleCopyInstallLink()}
                >
                  {t('settings.remoteControl.hook.binding.copyLink')}
                </Button>
              </div>
              <span className="text-11 leading-relaxed text-[var(--text-tertiary)]">
                {hook.enabled
                  ? t('settings.remoteControl.hook.notInstalled.waitingHint')
                  : t('settings.remoteControl.hook.notInstalled.hint')}
              </span>
            </div>
          ) : null}

          {!multiUi && isBindingFailure && !isNotInstalled ? (
            <div className="flex flex-col gap-1">
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 text-11 leading-relaxed text-[var(--error-fg)]">
                  {bindingState === 'denied'
                    ? t('settings.remoteControl.hook.binding.state.denied')
                    : (hook.binding?.message ??
                      t(`settings.remoteControl.hook.binding.state.${bindingState}`))}
                </span>
                <Button data-setting-id={imBotSettings.cindySlack.id}
                  variant="secondary"
                  size="xs"
                  compact
                  type="button"
                  onClick={() => handleReauthorize('enable')}
                  disabled={slackAuthActionPending}
                  aria-busy={slackAuthActionPending}
                >
                  {t(
                    slackAuthActionPending
                      ? 'settings.remoteControl.hook.binding.reauthorizing'
                      : 'settings.remoteControl.hook.binding.reauthorize',
                  )}
                </Button>
              </div>
              <span className="text-11 leading-relaxed text-[var(--text-tertiary)]">
                {t('settings.remoteControl.hook.binding.retryHint')}
              </span>
            </div>
          ) : null}

          {multiUi &&
          !hook.enabled &&
          !isNotInstalled &&
          hook.pendingBind !== null &&
          hook.pendingBind.state !== 'pending' ? (
            <div className="flex flex-col gap-1">
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 text-11 leading-relaxed text-[var(--error-fg)]">
                  {hook.pendingBind.state === 'denied'
                    ? t('settings.remoteControl.hook.binding.state.denied')
                    : (hook.pendingBind.message ??
                      t(`settings.remoteControl.hook.binding.state.${hook.pendingBind.state}`))}
                </span>
                <Button data-setting-id={imBotSettings.cindySlack.id}
                  variant="secondary"
                  size="xs"
                  compact
                  type="button"
                  onClick={() => handleReauthorize('enable')}
                  disabled={slackAuthActionPending}
                  aria-busy={slackAuthActionPending}
                >
                  {t(
                    slackAuthActionPending
                      ? 'settings.remoteControl.hook.binding.reauthorizing'
                      : 'settings.remoteControl.hook.binding.reauthorize',
                  )}
                </Button>
              </div>
              <span className="text-11 leading-relaxed text-[var(--text-tertiary)]">
                {t('settings.remoteControl.hook.binding.retryHint')}
              </span>
            </div>
          ) : null}

          {hook.enabled && multiUi ? (
            <div className="flex flex-col gap-1.5">
              {hook.bindings.map((b) => (
                <div
                  key={b.teamId}
                  className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--border-default)] px-2.5 py-2"
                >
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate text-13 font-medium text-[var(--text-primary)]">
                      {b.teamName ?? b.teamId}
                    </span>
                    <span className="truncate text-12 text-[var(--text-tertiary)]">
                      @{b.slackUserName ?? b.slackUserId}
                    </span>
                  </div>
                  {b.displaced ? (
                    <>
                      <span className={`shrink-0 text-11 ${b.communicationsEnabled !== undefined ? 'text-[var(--text-tertiary)]' : 'text-[var(--error-fg)]'}`}>
                        {t(b.communicationsEnabled !== undefined ? 'settings.remoteControl.hook.multi.botNotReceiving' : 'settings.remoteControl.hook.multi.displaced')}
                      </span>
                      <Button data-settings-search-action="Reauthorize this Slack workspace"
                        variant="secondary"
                        size="xs"
                        compact
                        type="button"
                        onClick={() =>
                          runSlackAuthAction(
                            () => hookControl.rebindTeam(b.teamId),
                            'settings.remoteControl.hook.toast.actionFailed',
                            true,
                          )
                        }
                        disabled={slackAuthActionPending}
                      >
                        {t(
                          b.communicationsEnabled !== undefined
                            ? 'settings.remoteControl.hook.multi.receiveBot'
                            : 'settings.remoteControl.hook.multi.rebind',
                        )}
                      </Button>
                    </>
                  ) : null}
                  <button data-settings-search-action="Remove this Slack workspace binding"
                    type="button"
                    onClick={() => void handleRemoveBinding(b)}
                    aria-label={t('settings.remoteControl.hook.multi.removeAria')}
                    className="shrink-0 rounded-lg p-1.5 text-[var(--text-tertiary)] transition-colors hover:text-[var(--text-primary)]"
                  >
                    <Trash2 size={13} />
                  </button>
                  {hook.serverSlackCommunications ? (
                    <label className="flex basis-full items-center justify-between gap-2 text-12 text-[var(--text-secondary)]">
                      {t('settings.remoteControl.hook.multi.localCommunications')}
                      <Switch data-setting-id={imBotSettings.cindySlack.id}
                        checked={b.communicationsEnabled === true}
                        disabled={hook.status !== 'connected' || slackAuthActionPending || hook.pendingBind?.state === 'pending'}
                        onCheckedChange={(enabled) => runSlackAuthAction(
                          () => hookControl.setSlackCommunications(b.teamId, enabled),
                          'settings.remoteControl.hook.toast.actionFailed',
                          true,
                        )}
                        aria-label={t('settings.remoteControl.hook.multi.localCommunications')}
                      />
                    </label>
                  ) : null}
                </div>
              ))}
              {hook.pendingBind?.state === 'pending' ? (
                <div className="flex items-center gap-2 rounded-xl border border-dashed border-[var(--border-default)] px-2.5 py-2">
                  <span className="min-w-0 flex-1 truncate text-12 text-[var(--text-tertiary)]">
                    {t('settings.remoteControl.hook.authorizing')}
                  </span>
                  {hook.pendingBind.authorizeUrl ? (
                    <Button data-setting-id={imBotSettings.cindySlack.id} variant="secondary" size="xs" compact type="button" onClick={() => void handleCopyLink()}>
                      {t('settings.remoteControl.hook.binding.copyLink')}
                    </Button>
                  ) : null}
                  <Button data-setting-id={imBotSettings.cindySlack.id}
                    variant="secondary"
                    size="xs"
                    compact
                    type="button"
                    onClick={() =>
                      runSlackAuthAction(
                        () => hookControl.cancelPendingBind(),
                        'settings.remoteControl.hook.toast.actionFailed',
                      )
                    }
                    disabled={slackAuthActionPending}
                  >
                    {t('settings.remoteControl.hook.multi.cancelPending')}
                  </Button>
                </div>
              ) : null}
              {isNotInstalled ? (
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 text-11 leading-relaxed text-[var(--error-fg)]">
                      {t('settings.remoteControl.hook.notInstalled.title')}
                    </span>
                    <Button data-setting-id={imBotSettings.cindySlack.id}
                      variant="secondary"
                      size="xs"
                      compact
                      type="button"
                      onClick={() => {
                        if (installUrl) void window.electronAPI.openExternal(installUrl);
                      }}
                    >
                      {t('settings.remoteControl.hook.installApp')}
                    </Button>
                    <Button data-setting-id={imBotSettings.cindySlack.id}
                      variant="secondary"
                      size="xs"
                      compact
                      type="button"
                      onClick={() => void handleCopyInstallLink()}
                    >
                      {t('settings.remoteControl.hook.binding.copyLink')}
                    </Button>
                    <Button data-setting-id={imBotSettings.cindySlack.id}
                      variant="secondary"
                      size="xs"
                      compact
                      type="button"
                      onClick={() =>
                        runSlackAuthAction(
                          () => hookControl.cancelPendingBind(),
                          'settings.remoteControl.hook.toast.actionFailed',
                        )
                      }
                      disabled={slackAuthActionPending}
                    >
                      {t('settings.remoteControl.hook.multi.cancelPending')}
                    </Button>
                  </div>
                  <span className="text-11 leading-relaxed text-[var(--text-tertiary)]">
                    {t('settings.remoteControl.hook.notInstalled.waitingHint')}
                  </span>
                </div>
              ) : null}
              {hook.pendingBind !== null &&
              hook.pendingBind.state !== 'pending' &&
              !isNotInstalled ? (
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 text-11 leading-relaxed text-[var(--error-fg)]">
                    {hook.pendingBind.reason === HOOK_BIND_REASON_ALREADY_BOUND
                      ? t('settings.remoteControl.hook.multi.alreadyBound', {
                          team:
                            hook.bindings.find((b) => b.teamId === hook.pendingBind?.teamId)
                              ?.teamName ??
                            hook.pendingBind.teamId ??
                            '',
                        })
                      : hook.pendingBind.state === 'denied'
                        ? t('settings.remoteControl.hook.binding.state.denied')
                        : (hook.pendingBind.message ??
                          t(`settings.remoteControl.hook.binding.state.${hook.pendingBind.state}`))}
                  </span>
                  <Button data-setting-id={imBotSettings.cindySlack.id}
                    variant="secondary"
                    size="xs"
                    compact
                    type="button"
                    onClick={() => {
                      const pending = hook.pendingBind;
                      if (pending?.purpose === 'communications' && pending.teamId) {
                        handleReauthorize('communications', pending.teamId);
                        return;
                      }
                      const rebindIntent = pending?.intent === 'rebind';
                      handleReauthorize(
                        rebindIntent ? 'rebind' : 'add',
                        rebindIntent ? (pending?.teamId ?? undefined) : undefined,
                      );
                    }}
                    disabled={slackAuthActionPending}
                    aria-busy={slackAuthActionPending}
                  >
                    {t(
                      slackAuthActionPending
                        ? 'settings.remoteControl.hook.binding.reauthorizing'
                        : 'settings.remoteControl.hook.binding.reauthorize',
                    )}
                  </Button>
                  <Button data-setting-id={imBotSettings.cindySlack.id}
                    variant="secondary"
                    size="xs"
                    compact
                    type="button"
                    onClick={() =>
                      runSlackAuthAction(
                        () => hookControl.cancelPendingBind(),
                        'settings.remoteControl.hook.toast.actionFailed',
                      )
                    }
                    disabled={slackAuthActionPending}
                  >
                    {t('settings.remoteControl.hook.multi.dismiss')}
                  </Button>
                </div>
              ) : null}
              {hook.serverMultiTeam ? (
                <Button data-setting-id={imBotSettings.cindySlack.id}
                  variant="secondary"
                  size="sm"
                  compact
                  type="button"
                  onClick={() =>
                    runSlackAuthAction(
                      () => hookControl.addBinding(),
                      'settings.remoteControl.hook.toast.actionFailed',
                      true,
                    )
                  }
                  disabled={slackAuthActionPending}
                >
                  <Plus size={12} />
                  {t('settings.remoteControl.hook.multi.addWorkspace')}
                </Button>
              ) : null}
            </div>
          ) : null}

          {hook.enabled && !multiUi && bindingState === 'confirmed' ? (
            <span className="text-11 leading-relaxed text-[var(--text-tertiary)]">
              {t('settings.remoteControl.hook.slackBoundHint')}
            </span>
          ) : null}

          {hasActiveSlackBinding ? (
            <>
              <div className="h-px w-full bg-[var(--border-default)]" />
              <div className="flex flex-col gap-1.5">
                <span className="text-12 font-medium text-[var(--text-secondary)]">
                  {t('settings.remoteControl.hook.lifecycleAnnouncement.label')}
                </span>
                <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-default)] px-3 py-2.5">
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <span className="text-13 text-[var(--text-primary)]">
                      {t('settings.remoteControl.hook.lifecycleAnnouncement.cellLabel')}
                    </span>
                    <span className="text-11 leading-relaxed text-[var(--text-tertiary)]">
                      {t('settings.remoteControl.hook.lifecycleAnnouncement.hint')}
                    </span>
                  </div>
                  <Switch data-setting-id={imBotSettings.cindySlack.id}
                    checked={hook.lifecycleAnnouncement}
                    onCheckedChange={handleLifecycleAnnouncementToggle}
                    aria-label={t('settings.remoteControl.hook.lifecycleAnnouncement.label')}
                  />
                </div>
              </div>
            </>
          ) : null}

          {hook.enabled && !show ? sharedSettingsPointer : null}
        </div>
      </ImChannelSettingsCard>
  );

  const renderProviderCard = (provider: NeutralCardProvider) => {
    const setting = provider === 'telegram'
      ? imBotSettings.cindyTelegram
      : provider === 'feishu'
        ? imBotSettings.cindyFeishu
        : provider === 'discord'
          ? imBotSettings.cindyDiscord
          : provider === 'wecom'
            ? imBotSettings.cindyWecom
            : provider === 'dingtalk'
              ? imBotSettings.cindyDingtalk
              : provider === 'taptap' ? imBotSettings.cindyTaptap : imBotSettings.cindyX;
    const view = hook[provider] as ProviderHookView | undefined;
    if (view === undefined) return null;
    const cs = providerCardState(provider, view);
    const storeAccounts = provider === 'feishu' && view.multiBindAvailable === true;
    if (!cs.visible) return null;
    return (
      <ImChannelSettingsCard
        id={`cindy-im-${provider}`}
        title={show ? t('settings.imBot.ways.official') : t(
          provider === 'telegram'
            ? 'settings.tina.prefs.providerTelegram'
            : provider === 'feishu'
              ? 'settings.tina.prefs.providerFeishu'
              : provider === 'discord'
                ? 'settings.tina.prefs.providerDiscord'
                : provider === 'wecom'
                  ? 'settings.tina.prefs.providerWecom'
                  : provider === 'dingtalk'
                    ? 'settings.tina.prefs.providerDingtalk'
                    : provider === 'taptap'
                      ? 'settings.tina.prefs.providerTaptap'
                      : 'settings.tina.prefs.providerX',
        )}
        description={t(`settings.remoteControl.hook.${provider}.description`)}
        routeSummary={companion ? null : cs.bindingLine}
        status={<ChannelStatusBadge tone={cs.badge.tone} label={cs.badge.label} />}
        headerAction={
          <Switch data-setting-id={setting.id}
            checked={cs.toggleChecked}
            disabled={!view.enabled && view.url.length === 0}
            onCheckedChange={(enabled) => handleProviderToggle(provider, enabled)}
            aria-label={t(`settings.remoteControl.hook.${provider}.toggleAria`)}
          />
        }
        expanded={expandedCard === provider || show === provider}
        staticOpen={show === provider}
        onToggle={() => toggleCard(provider)}
      >
        <div className="flex flex-col gap-2">
          {view.enabled &&
          view.status === 'error' &&
          cs.errorText &&
          cs.errorText !== cs.badge.label ? (
            <span className="text-11 leading-relaxed text-[var(--error-fg)]">{cs.errorText}</span>
          ) : null}

          {provider === 'feishu' && view.applications !== undefined ? renderFeishuApplications(view) : <>
          {!view.enabled ? (
            <span className="text-11 leading-relaxed text-[var(--text-tertiary)]">
              {t(`settings.remoteControl.hook.${provider}.disabledHint`)}
            </span>
          ) : null}

          {cs.bindingLine !== null && (!cs.confirmed || companion) ? (
            <span
              className={`text-11 leading-relaxed ${
                cs.state === 'failed' ||
                cs.state === 'denied' ||
                cs.state === 'expired' ||
                cs.state === 'superseded'
                  ? 'text-[var(--error-fg)]'
                  : 'text-[var(--text-tertiary)]'
              }`}
            >
              {cs.bindingLine}
            </span>
          ) : null}


          {provider === 'feishu' &&
          view.enabled &&
          !view.capabilityPending &&
          !view.available &&
          view.status !== 'error' ? (
            <span className="text-11 leading-relaxed text-[var(--text-tertiary)]">
              {t(
                personalAccount
                  ? 'settings.remoteControl.hook.feishu.unavailableHintPersonal'
                  : 'settings.remoteControl.hook.feishu.unavailableHint',
              )}
            </span>
          ) : null}

          {provider === 'feishu' && cs.confirmed && !storeAccounts && view.binding ? workingDeviceHint(view.binding) : null}

          {(provider === 'discord' || provider === 'wecom' || provider === 'dingtalk' || provider === 'taptap') &&
            view.enabled && view.available && cs.inProgress && cs.binding?.bindCode
            ? renderBindCode(provider, cs.binding, cs.actions)
            : null}

          {provider === 'taptap' && view.available && cs.inProgress && cs.binding?.principalId
            ? renderTaptapAccount(cs.binding)
            : null}

          {provider === 'taptap' && view.enabled && view.available && cs.confirmed ? (
            <span className="text-11 leading-relaxed text-[var(--text-tertiary)]">
              {t('settings.remoteControl.hook.taptap.linkedHint')}
            </span>
          ) : null}

          {view.enabled && view.available ? (
            <div className="flex flex-wrap items-center gap-2">
              {cs.inProgress && cs.binding?.connectUrl ? (
                <>
                  {cs.actions.includes('open_connect_url') ? (
                    <Button data-settings-search-action="Open the channel connection or group setup link"
                      variant="secondary"
                      size="xs"
                      compact
                      type="button"
                      onClick={() => handleProviderOpen(provider, 'connect')}
                    >
                      {t(`settings.remoteControl.hook.${provider}.openApp`)}
                    </Button>
                  ) : null}
                  {cs.actions.includes('copy_connect_url') ? (
                    <Button data-settings-search-action="Copy the channel connection link"
                      variant="secondary"
                      size="xs"
                      compact
                      type="button"
                      onClick={() => void handleCopyProviderLink(provider)}
                    >
                      {t('settings.remoteControl.hook.binding.copyLink')}
                    </Button>
                  ) : null}
                </>
              ) : null}
              {provider === 'taptap' && cs.inProgress && cs.actions.includes('confirm') &&
              cs.binding?.attemptId && cs.binding.principalId && hookControl.providerBindConfirm ? (
                <Button data-settings-search-action="Confirm linking the shown TapTap account"
                  variant="cta"
                  size="xs"
                  compact
                  type="button"
                  loading={confirmingAttempt === cs.binding.attemptId}
                  onClick={() => confirmTaptapLink(cs.binding!.attemptId!, cs.binding!.principalId!)}
                >
                  {t('settings.remoteControl.hook.taptap.account.confirm')}
                </Button>
              ) : null}
              {cs.inProgress && cs.actions.includes('cancel') ? (
                <Button data-settings-search-action="Start or cancel linking this bot account"
                  variant="secondary"
                  size="xs"
                  compact
                  type="button"
                  onClick={() => runHookAction(() => hookControl.providerBindCancel(provider))}
                >
                  {t(`settings.remoteControl.hook.${provider}.cancel`)}
                </Button>
              ) : null}
              {cs.confirmed && !storeAccounts ? (
                <>
                  {cs.actions.includes('open_provider') ? (
                    <Button data-settings-search-action="Open the channel connection or group setup link"
                      variant="secondary"
                      size="xs"
                      compact
                      type="button"
                      onClick={() => handleProviderOpen(provider, 'provider')}
                    >
                      {t(`settings.remoteControl.hook.${provider}.openBot`)}
                    </Button>
                  ) : null}
                  {cs.actions.includes('add_to_group') ? (
                    <Button data-settings-search-action="Open the channel connection or group setup link"
                      variant="secondary"
                      size="xs"
                      compact
                      type="button"
                      onClick={() => handleProviderOpen(provider, 'add-to-group')}
                    >
                      {t(`settings.remoteControl.hook.${provider}.addToGroup`)}
                    </Button>
                  ) : null}
                  {provider === 'feishu' && cs.actions.includes('select_device') && view.binding?.workingDevice?.isCurrent !== true ? (
                    <Button id={imBotSettings.cindyFeishuWorkingDevice.targetId} data-setting-id={imBotSettings.cindyFeishuWorkingDevice.id}
                      variant="secondary" size="xs" compact type="button"
                      disabled={selectingWorkingDevice || !view.available || view.status !== 'connected'}
                      onClick={() => void selectWorkingDevice()}>
                      {t('settings.remoteControl.hook.feishu.setWorkingDevice')}
                    </Button>
                  ) : null}
                  {cs.actions.includes('revoke') ? (
                    <Button data-settings-search-action="Unlink this bot account"
                      variant="secondary"
                      size="xs"
                      compact
                      type="button"
                      onClick={() => void handleProviderUnlink(provider)}
                    >
                      {t(`settings.remoteControl.hook.${provider}.unlink`)}
                    </Button>
                  ) : null}
                </>
              ) : cs.canStartLink ? (
                <Button data-settings-search-action="Start or cancel linking this bot account"
                  variant="secondary"
                  size="xs"
                  compact
                  type="button"
                  onClick={() => runHookAction(() => hookControl.providerBindStart(provider))}
                >
                  {t(
                    cs.state === 'none' || storeAccounts
                      ? `settings.remoteControl.hook.${provider}.connect`
                      : `settings.remoteControl.hook.${provider}.retry`,
                  )}
                </Button>
              ) : null}
            </div>
          ) : null}

          {storeAccounts && (view.bindings?.length ?? 0) > 0 ? (
            <>
              <SettingsCard id={imBotSettings.cindyFeishuWorkingDevice.targetId}>
                {view.bindings!.map((account) => renderFeishuAccount(account, view))}
              </SettingsCard>
              <div className="flex flex-wrap items-center gap-2">
                <Button data-settings-search-action="Open the channel connection or group setup link"
                  variant="secondary" size="xs" compact type="button"
                  disabled={!view.enabled || !view.available || view.status !== 'connected'}
                  onClick={() => handleProviderOpen('feishu', 'provider')}>
                  {t('settings.remoteControl.hook.feishu.openBot')}
                </Button>
              </div>
            </>
          ) : null}

          {provider === 'feishu' && view.feishuGroupSettingsAvailable && hookControl.listFeishuGroups
            && hookControl.setFeishuGroupSettings && cs.binding?.state === 'confirmed' && cs.binding.scopeId
            ? <SettingsCard>{renderFeishuGroupSettings(view, cs.binding.scopeId, true)}</SettingsCard> : null}

          {provider === 'feishu' && view.enabled && view.available && cs.inProgress && cs.binding?.bindCode
            ? renderBindCode('feishu', cs.binding, cs.actions)
            : null}

          </>}

          {provider === 'x' ? <>
            <XUsageGuide companion={!!view.companionBotId} />
            {companion ? (
              <div className="flex flex-col gap-2 border-t border-[var(--border-default)] pt-3">
                <CompanionXAssignment companion={companion} companionBotId={view.companionBotId ?? null}
                  settingId={imBotSettings.cindy.id}
                  assign={(assign, expectedBotId) => setXCompanion(assign ? companion.id : null, expectedBotId)} />
              </div>
            ) : view.companionBotId ? (
              <div className="flex flex-col gap-2 border-t border-[var(--border-default)] pt-3">
                <p className="text-12 leading-relaxed text-[var(--text-secondary)]">{t('bots.channels.officialX.managed')}</p>
                <Button data-setting-id={imBotSettings.cindy.id} variant="secondary" size="sm" type="button" disabled={companionPending}
                  onClick={() => void removeXCompanion()}>{t('bots.channels.officialX.remove')}</Button>
              </div>
            ) : null}
          </> : null}

          {provider === 'telegram' && cs.confirmed && view.behaviorAvailable === true ? (
            <OfficialMoreSettings key={cs.binding?.bindingId ?? 'telegram-unbound'}>
              <TelegramBehaviorSettings
                source="official"
                bindingId={cs.binding?.bindingId ?? undefined}
              />
            </OfficialMoreSettings>
          ) : null}
          {(provider === 'wecom' || provider === 'dingtalk') && deviceId === null
            ? <OrgImPluginRow provider={provider} />
            : null}
          {view.enabled && !view.companionBotId && !show && !companion ? sharedSettingsPointer : null}
        </div>
      </ImChannelSettingsCard>
    );
  };

  const officialReplyTarget = (provider: CindyImCard): ImReplyTarget => {
    const current = provider === 'slack'
      ? hook.companionBotId ?? null
      : (hook[provider] as ProviderHookView | undefined)?.companionBotId ?? null;
    return {
      supported: typeof hookControl.setProviderCompanion === 'function',
      companionBotId: current,
      companion: current ? bots.find((bot) => bot.id === current) ?? null : null,
      pending: companionPending,
      change: async (next) => {
        if (companionPending) return;
        setCompanionPending(true);
        try {
          const actionOwner = getDataOwnerGeneration();
          const requestedAtRevision = ++viewRevisionRef.current;
          const result = await hookControl.setProviderCompanion!(provider, next, current);
          if (viewRevisionRef.current === requestedAtRevision) applyView(result.hook, actionOwner);
        } catch {
          toast.error(t('settings.imBot.replyTarget.updateFailed'));
        } finally {
          setCompanionPending(false);
        }
      },
    };
  };

  const summary: OfficialImSummary = {
    slack: { visible: true, enabled: hook.enabled, linked: toggleChecked, tone: slackBadge.tone, label: slackBadge.label,
      companionBotId: hook.companionBotId ?? null },
  };
  for (const provider of ['telegram', 'feishu', 'discord', 'wecom', 'dingtalk', 'taptap', 'x'] as const) {
    const view = hook[provider] as ProviderHookView | undefined;
    if (!view) continue;
    const cs = providerCardState(provider, view);
    summary[provider] = { visible: cs.visible, enabled: view.enabled, linked: cs.confirmed, tone: cs.badge.tone, label: cs.badge.label,
      companionBotId: view.companionBotId ?? null };
  }
  pendingSummaryRef.current = summary;

  if (show === 'list') return null;
  if (show === 'projects') return <div className="flex flex-col gap-3">{renderProjectsSection()}</div>;
  if (show) {
    const card = show === 'slack' ? renderSlackCard() : renderProviderCard(show);
    if (!card) return null;
    const enabled = show === 'slack' ? hook.enabled : (hook[show] as ProviderHookView | undefined)?.enabled === true;
    const replyTarget = officialReplyTarget(show);
    const replySetting = {
      slack: 'cindySlack', telegram: 'cindyTelegram', feishu: 'cindyFeishu', discord: 'cindyDiscord', wecom: 'cindyWecom',
      dingtalk: 'cindyDingtalk', taptap: 'cindyTaptap', x: 'cindyX',
    } as const;
    const showReply = enabled && replyTarget.supported;
    const showProject = enabled && show !== 'slack' && !replyTarget.companionBotId;
    const inner = (
      <>
        {card}
        {showReply || showProject ? (
          <SettingsCard>
            {showReply ? <ImReplyTargetField target={replyTarget} setting={replySetting[show]} official /> : null}
            {showProject ? renderOfficialProjectRow() : null}
          </SettingsCard>
        ) : null}
        {showProject && officialDefaultFullAccess() ? (
          <p className="flex gap-1.5 text-12 leading-[1.4] text-[var(--text-secondary)]">
            <AlertTriangle size={14} aria-hidden className="mt-px shrink-0 text-[var(--warning-fg)]" />
            <span>
              {t('settings.remoteControl.hook.form.defaultProjectFullAccessWarning', {
                name: sharedDefaultWorkspace ?? t('settings.tina.chat.title'),
              })}
            </span>
          </p>
        ) : null}
      </>
    );
    return <section className="flex min-w-0 flex-col gap-3.5">{inner}</section>;
  }

  if (projectsOnly) return projectsSectionVisible ? <div className="flex flex-col gap-3">{renderProjectsSection()}</div> : null;

  return (
    <div className="flex flex-col gap-3">
      {!companion ? <HookConnectionsDescription /> : null}

      {!companion ? renderSlackCard() : null}

      {!companion ? renderProviderCard('telegram') : null}
      {!companion ? renderProviderCard('feishu') : null}
      {!companion ? renderProviderCard('discord') : null}
      {!companion ? renderProviderCard('wecom') : null}
      {!companion ? renderProviderCard('dingtalk') : null}
      {!companion ? renderProviderCard('taptap') : null}
      {renderProviderCard('x')}

      {projectsSectionVisible ? renderProjectsSection() : null}
    </div>
  );
}

export function HookConnectionsDescription() {
  const { t } = useTranslation();
  return (
    <p className="text-12 text-[var(--text-tertiary)]">
      {t('settings.remoteControl.hook.description')}
    </p>
  );
}

function RemovedProjects({ projects, pending, onRestore }: {
  projects: ReadonlyArray<readonly [name: string, directory: string]>;
  pending: boolean;
  onRestore: (directory: string) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <div data-im-removed-projects="" className="flex flex-col">
      <button
        type="button"
        data-settings-search-action="Show projects removed from the IM project list"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex min-h-8 w-fit items-center gap-1.5 rounded-[8px] text-left text-13 font-medium text-[var(--text-secondary)] outline-none transition-colors duration-[var(--motion-fast)] hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
      >
        <span>{t('settings.remoteControl.hook.removeProject.removedTitle')}</span>
        <span className="font-normal tabular-nums text-[var(--text-tertiary)]">{projects.length}</span>
        <ChevronDown size={14} aria-hidden
          className={cn('shrink-0 transition-transform duration-[var(--motion-fast)]', open && 'rotate-180')} />
      </button>
      <Collapse open={open}>
        {open ? (
          <SettingsCard className="mt-2">
            {projects.map(([name, directory]) => (
              <SettingsRow
                key={directory}
                title={name}
                hint={<span className="line-clamp-2 [overflow-wrap:anywhere]" title={directory}>{directory}</span>}
                trailing={
                  <Button
                    data-settings-search-action="Add this project back to the IM project list"
                    variant="secondary"
                    size="sm"
                    compact
                    type="button"
                    disabled={pending}
                    aria-label={t('settings.remoteControl.hook.removeProject.restoreAria', { name })}
                    onClick={() => onRestore(directory)}
                  >
                    {t('settings.remoteControl.hook.removeProject.restore')}
                  </Button>
                }
              />
            ))}
          </SettingsCard>
        ) : null}
      </Collapse>
    </div>
  );
}

function OfficialMoreSettings({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-2 flex flex-col border-t border-[var(--border-default)] pt-3">
      <button
        type="button"
        data-settings-search-action="Show more settings for the official bot"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex min-h-8 w-full items-center justify-between gap-3 rounded-[8px] text-left text-13 font-medium text-[var(--text-primary)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
      >
        <span>{t('settings.imBot.sections.more')}</span>
        <ChevronDown size={14} aria-hidden
          className={cn('shrink-0 text-[var(--text-secondary)] transition-transform duration-[var(--motion-fast)]', open && 'rotate-180')} />
      </button>
      <Collapse open={open}>
        {open ? <div className="flex flex-col gap-5 pt-3">{children}</div> : null}
      </Collapse>
    </div>
  );
}
