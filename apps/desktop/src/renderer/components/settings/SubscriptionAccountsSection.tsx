import { isAntigravityProviderId } from '@cindy/maker-shared/branding';
import {
  ChartNoAxesColumn,
  ChevronRight,
  CircleMinus,
  CircleSlash,
  FolderOpen,
  KeyRound,
  LogIn,
  MoreHorizontal,
  Pencil,
  Plus,
  RotateCcw,
  UserRound,
} from 'lucide-react';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  formatClaudeSubscriptionPlanLabel,
  formatCodexPlanLabel,
} from '@/lib/subscriptionPlanLabel';
import { toast } from '@/lib/toast';
import { remainingPercentLabel } from '@/lib/quotaHeadline';
import { subscriptionAccountErrorKey } from './subscriptionAccountErrors';
import { cn } from '@/lib/utils';
import {
  QUOTA_WINDOW_COLUMNS,
  QuotaHoverCard,
  QuotaWindowSubgridContext,
} from '../status/QuotaHoverCard';
import { buildSubscriptionAccountUsageCard } from '../status/usageCardModel';
import { QUOTA_TEXT_COLOR_CLASSES, quotaSeverity } from '../status/QuotaBar';
import { extractAccountQuotaState } from '@cindy/maker-shared/quota-pool-math';
import {
  isPluginEngineProviderIdShape,
  isSwitchableAccountIdentity,
  isUnusedDefaultAccount,
  type SubscriptionAccountCommand,
  type SubscriptionAccountView,
  type SubscriptionPoolView,
  type SubscriptionProvider,
} from '../../../shared/subscriptionAccounts';
import {
  CONCURRENCY_LIMIT_OPTIONS,
  CONCURRENCY_LIMIT_UNLIMITED,
  concurrencyLimitFromOption,
  concurrencyLimitOptionValue,
} from '../../../shared/providerGroup';
import { shouldShowOpenPathError } from '../../../shared/openPathResult';
import { isClassicalLocale, modernLocaleOf } from '../../../shared/locale';
import { providersSettings } from './ProvidersSection.settings-search';
import { useAccountsRoute } from '@/features/model-groups/modelGroupsClient';
import { RouteStrategyControl } from './RouteStrategyControl';
import { SortableSettingsRows } from './SortableSettingsRows';
import { useSettingDefinition } from './useSettingDefinition';
import { codexAccountErrorKeys, codexResetScope } from '../../../shared/subscriptionAccounts';
import { useCodexRateLimits } from '@/hooks/useCodexRateLimits';
import { useCodexRateLimitReset } from '@/hooks/useCodexRateLimitReset';
import { CodexResetCredits } from '../status/CodexResetCredits';
import {
  MergeProviderButton,
  MoveAccountMenu,
  confirmRemoteExposureAdd,
  isRemoteExposureRequiredError,
  useMoveSubscriptionAccount,
  useSubscriptionPlacementTargets,
} from './SubscriptionPlacement';
import type { OpenAiGroupAccount } from '../../../shared/openAiAccountGroup';
import { openAiGroupFailureKey } from './OpenAiAccountGroupSection';
import { pluginEngineUsageAccount } from '../status/pluginEngineUsageAccount';
import { usePluginEngines } from '@/hooks/usePluginEngines';
import { ExistingSubscriptionLogins } from './ExistingSubscriptionLogins';
import { usePluginEngineSignIn } from './PluginEngineSignIn';
import { SettingsTextInput } from './SettingsTextInput';
import {
  computeSettingsAccountsPool,
  PoolQuotaSummaryBanner,
  settingsAccountQuotaModel,
  SubscriptionCapacityStrip,
} from './SubscriptionCapacityStrip';
import { useProvidersPageApi } from './providersPageApi';

function SubscriptionAccountNameInput({
  initialName,
  onChange,
}: {
  initialName: string;
  onChange: (name: string) => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(initialName);
  return (
    <SettingsTextInput
      data-setting-id={providersSettings.subscriptionAccounts.id}
      aria-label={t('settings.providers.pill.rename')}
      value={name}
      maxLength={64}
      autoFocus
      onChange={(value) => {
        setName(value);
        onChange(value);
      }}
    />
  );
}

function pluginEngineKeyOf(providerId: string): string {
  return providerId.slice('acp-plugin:'.length).replace(/~[a-z0-9]{8}$/, '');
}

function AccountResetCredits({ scope }: { scope: string }) {
  const { snapshot, refresh } = useCodexRateLimits(true, scope);
  const reset = useCodexRateLimitReset(snapshot, refresh, scope);
  return <CodexResetCredits variant="embedded" providerId={scope} snapshot={snapshot}
    onChanged={refresh} busy={reset.busy} canReset={reset.canReset} canRetry={reset.canRetry}
    onReset={credit => void reset.reset(credit)} />;
}

const statusDot: Record<SubscriptionAccountView['status'], string> = {
  ready: 'var(--remote-status-ready)',
  limited: 'var(--warning-fg)',
  'signed-out': 'var(--error-fg)',
  unavailable: 'var(--remote-status-disconnected)',
};

function isUnusedDefaultSlot(accounts: SubscriptionAccountView[]): boolean {
  return accounts.length === 1 && isUnusedDefaultAccount(accounts[0]);
}

export const SubscriptionPoolViewCache = createContext<Map<string, SubscriptionPoolView> | null>(null);

const LOADING_REVEAL_MS = 200;

function AccountListPlaceholder({ reserve, label, compact = false }: {
  reserve: boolean;
  label: string;
  compact?: boolean;
}) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), LOADING_REVEAL_MS);
    return () => window.clearTimeout(timer);
  }, []);
  if (!reserve && !visible) return null;
  const block = 'rounded-full bg-[var(--surface-chip)]';
  if (compact) {
    return (
      <div role="status" aria-label={label} data-testid="subscription-accounts-loading" className="mt-1.5 flex h-[17px] items-center">
        <div aria-hidden="true" className={cn('flex items-center gap-4', visible ? 'animate-fade-in' : 'invisible')}>
          <span className={cn('h-2.5 w-36', block)} />
          <span className={cn('h-2.5 w-14', block)} />
        </div>
      </div>
    );
  }
  return (
    <div
      role="status"
      aria-label={label}
      data-testid="subscription-accounts-loading"
      className="mt-4 border-t border-[var(--border-default)] pb-7 pt-4"
    >
      <div aria-hidden="true" className={visible ? 'animate-fade-in' : 'invisible'}>
        <div className="flex items-center gap-3">
          <span className={cn('size-8 shrink-0', block)} />
          <div className="min-w-0 flex-1">
            <div className={cn('h-3 w-44 max-w-full', block)} />
            <div className={cn('mt-2 h-2.5 w-20', block)} />
          </div>
          <span className={cn('h-7 w-28 shrink-0', block)} />
        </div>
        <div className="mt-6 flex items-center gap-4 [@container(min-width:440px)]:ml-11">
          <span className={cn('h-2.5 w-8 shrink-0', block)} />
          <span className={cn('h-1.5 flex-1', block)} />
          <span className={cn('h-2.5 w-16 shrink-0', block)} />
        </div>
        <div className={cn('mt-6 h-2.5 w-36 max-w-full [@container(min-width:440px)]:ml-11', block)} />
      </div>
    </div>
  );
}

function AccountTag({ children }: { children: ReactNode }) {
  return (
    <Badge tone="outline">
      {children}
    </Badge>
  );
}

function hasPluginQuotaReading(account: SubscriptionAccountView | undefined, now: number): boolean {
  const usage = account?.usage?.plugin;
  return Boolean(usage?.balances?.length || usage?.windows?.some(window => !window.resetsAt || window.resetsAt > now));
}

function verifiedAntigravityAccountKey(account: SubscriptionAccountView): string | null {
  if (account.paused || account.apiKey || account.authIssue) return null;
  if (account.status !== 'ready' && account.status !== 'limited') return null;
  const key = account.accountKey?.trim();
  return key ? key : null;
}

function sharedAntigravityQuotaAccountIds(
  accounts: readonly SubscriptionAccountView[],
  isAntigravity: boolean,
): ReadonlySet<string> {
  if (!isAntigravity || accounts.length < 2) return new Set();
  const counts = new Map<string, number>();
  for (const account of accounts) {
    const key = verifiedAntigravityAccountKey(account);
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const ids = new Set<string>();
  for (const account of accounts) {
    const key = verifiedAntigravityAccountKey(account);
    if (key && (counts.get(key) ?? 0) >= 2) ids.add(account.id);
  }
  return ids;
}

export function SubscriptionAccountsSection({
  providerId,
  kind = providerId as SubscriptionProvider,
  providerName,
  locationLabel,
  defaultUsage,
  dashboard,
  expectAccounts = true,
  openAiAccounts,
  localHost = false,
}: {
  providerId: string;
  kind?: SubscriptionProvider;
  providerName?: string;
  locationLabel?: string;
  defaultUsage?: ReactNode;
  dashboard?: { label: string; onOpen: () => void };
  expectAccounts?: boolean;
  openAiAccounts?: readonly OpenAiGroupAccount[];
  localHost?: boolean;
}) {
  const pageApi = useProvidersPageApi();
  const { t, i18n } = useTranslation();
  const directoryHintId = useId();
  const locale = i18n?.resolvedLanguage ?? i18n?.language;
  const accountSetting = useSettingDefinition(providersSettings.subscriptionAccounts);
  const { confirm } = useConfirmDialog();
  const cache = useContext(SubscriptionPoolViewCache);
  const [view, setView] = useState<SubscriptionPoolView | null>(() => cache?.get(providerId) ?? null);
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState<ReadonlySet<string>>(() => new Set());
  const activeTests = useRef(new Set<string>());
  const login = useRef<string | null>(null);
  const inFlight = useRef(false);
  const plugin = isPluginEngineProviderIdShape(providerId);
  const engineKey = plugin ? pluginEngineKeyOf(providerId) : null;
  const engines = usePluginEngines(plugin);
  const pluginSignIn = usePluginEngineSignIn();
  const epoch = useRef(0);
  type ManualRead = Pick<Extract<SubscriptionAccountCommand, { action: 'read' }>, 'retryStatus' | 'refreshUsageAccountId'>;
  const retrying = useRef<ManualRead | undefined>(undefined);
  const refreshAfterRetry = useRef(false);
  const refresh = useCallback(async function readAccounts(manual?: ManualRead, onError?: (key: string) => void): Promise<void> {
    if (retrying.current) {
      if (!manual) refreshAfterRetry.current = true;
      return;
    }
    retrying.current = manual;
    const retryStatus = manual?.retryStatus;
    const current = ++epoch.current;
    setRefreshing(true);
    try {
      const next = await pageApi.subscriptionAccounts.command({
        action: 'read',
        providerId,
        ...(plugin ? manual : {}),
      });
      if (current === epoch.current) {
        cache?.set(providerId, next);
        setView(next);
        setFailed(false);
        const refreshedAccount = manual?.refreshUsageAccountId ? next.accounts.find(account => account.id === manual.refreshUsageAccountId) : undefined;
        const unavailable = retryStatus && next.accounts.find(account =>
          (retryStatus === true || retryStatus === account.id) && account.status === 'unavailable');
        if (unavailable) {
          onError?.(codexAccountErrorKeys.get(unavailable.codexErrorReason ?? '') ?? 'subscriptionAccounts.unavailable');
        } else if (manual?.refreshUsageAccountId && !refreshedAccount?.usageRefreshTimedOut && !hasPluginQuotaReading(refreshedAccount, Date.now())) {
          onError?.('providerShare.insights.usageUnavailable');
        }
      }
    } catch (error) {
      if (current === epoch.current) {
        if (!manual?.refreshUsageAccountId) setFailed(true);
        const key = manual && subscriptionAccountErrorKey(error);
        if (key) onError?.(key);
      }
    } finally {
      if (current === epoch.current) {
        retrying.current = undefined;
        if (refreshAfterRetry.current) {
          refreshAfterRetry.current = false;
          await readAccounts();
        } else {
          setRefreshing(false);
        }
      }
    }
  }, [providerId, cache, plugin]);
  const retryNotice = useRef<string | null>(null);
  const statusReadOnly = plugin && view?.pluginEngine?.statusReadOnly === true;
  const verifying = useRef<string | null>(null);
  const retry = (manual: ManualRead) => {
    if (retryNotice.current) toast.dismiss(retryNotice.current);
    return refresh(manual, key => { retryNotice.current = toast.error(t(key)); });
  };
  useEffect(() => {
    void refresh();
    const unsubscribe = pageApi.subscriptionAccounts.onChanged((event) => {
      if (event.change === 'usage' && retrying.current?.refreshUsageAccountId) return;
      if (engineKey ? pluginEngineKeyOf(event.providerId) === engineKey && event.providerId.startsWith('acp-plugin:')
        : event.providerId === kind) void refresh();
    });
    const focus = () => {
      const verified = verifying.current;
      verifying.current = null;
      void refresh(verified ? { retryStatus: verified } : undefined);
    };
    window.addEventListener('focus', focus);
    const timer = window.setInterval(() => { void refresh(); }, 60_000);
    return () => {
      ++epoch.current;
      retrying.current = undefined;
      refreshAfterRetry.current = false;
      unsubscribe();
      window.removeEventListener('focus', focus);
      window.clearInterval(timer);
      if (login.current)
        void pageApi.subscriptionAccounts
          .command({ action: 'cancel', providerId, loginKey: login.current })
          .catch(() => {});
    };
  }, [providerId, kind, engineKey, refresh]);
  const builtinTargets = useSubscriptionPlacementTargets(plugin ? null : kind, providerId);
  const placementTargets = engineKey
    ? engines.filter((engine) => (engine.accountProviderOf ?? engine.key) === engineKey && engine.providerId !== providerId)
      .map((engine) => ({
        id: engine.providerId,
        name: engine.name,
        remoteEnabled: engine.remoteUse?.enabled === true,
        shareSupported: engine.remoteUse?.shareSupported === true,
      }))
    : builtinTargets;
  const pluginInfo = view?.pluginEngine;
  const pluginMethods = pluginInfo?.methods ?? [];
  const signInFields = async (title: string): Promise<{ methodId?: string; secret?: string } | null> =>
    plugin ? pluginSignIn(pluginMethods, title) : {};
  const moveAccount = useMoveSubscriptionAccount(providerId, () => void refresh());
  const run = async (
    command: SubscriptionAccountCommand,
    options?: { retryRemoteExposure?: boolean },
  ): Promise<'ok' | 'retry-remote' | 'error'> => {
    if (inFlight.current) return 'error';
    inFlight.current = true;
    setBusy(true);
    if (command.action === 'add' || command.action === 'login' || command.action === 'token-login')
      login.current = command.loginKey;
    try {
      await pageApi.subscriptionAccounts.command(command);
      await refresh();
      return 'ok';
    } catch (error) {
      if (options?.retryRemoteExposure && isRemoteExposureRequiredError(error)) {
        await refresh();
        return 'retry-remote';
      }
      const key = subscriptionAccountErrorKey(error);
      if (key) toast.error(t(key));
      await refresh();
      return 'error';
    } finally {
      inFlight.current = false;
      login.current = null;
      setBusy(false);
    }
  };
  const enginesRef = useRef(engines);
  enginesRef.current = engines;
  const exposureTarget = () => {
    const current = engineKey ? enginesRef.current.find((engine) => engine.providerId === providerId) : undefined;
    const base = !current && engineKey ? enginesRef.current.find((engine) => engine.key === engineKey) : undefined;
    return {
      current,
      name: current?.name ?? providerName ?? providerId,
      shareSupported: current?.remoteUse?.shareSupported ?? base?.remoteUse?.shareSupported ?? true,
    };
  };
  const scopeEpoch = useRef(0);
  const activeSignIn = useRef<symbol | null>(null);
  useEffect(() => {
    const current = ++scopeEpoch.current;
    return () => {
      if (scopeEpoch.current === current) scopeEpoch.current += 1;
      activeSignIn.current = null;
    };
  }, [providerId, kind, engineKey]);
  const runSignInWithExposure = async (
    title: string,
    shouldPreConfirm: boolean,
    buildCommand: (fields: { methodId?: string; secret?: string }, allowRemoteExposure: boolean) => SubscriptionAccountCommand,
  ) => {
    if (inFlight.current || activeSignIn.current !== null) return;
    const currentScope = scopeEpoch.current;
    const token = Symbol('sign-in');
    activeSignIn.current = token;
    const isCurrent = () => scopeEpoch.current === currentScope && activeSignIn.current === token;
    try {
      const target = exposureTarget();
      const warnRemote = shouldPreConfirm && target.current?.remoteUse?.enabled === true;
      if (warnRemote) {
        const confirmed = await confirmRemoteExposureAdd(confirm, t, {
          name: target.name,
          shareSupported: target.shareSupported,
        });
        if (!confirmed || !isCurrent()) return;
      }
      const fields = await signInFields(title);
      if (!fields || !isCurrent()) return;
      const outcome = await run(buildCommand(fields, warnRemote), { retryRemoteExposure: plugin && !warnRemote });
      if (outcome !== 'retry-remote' || !isCurrent()) return;
      const latest = exposureTarget();
      const retryConfirmed = await confirmRemoteExposureAdd(confirm, t, {
        name: latest.name,
        shareSupported: latest.shareSupported,
      });
      if (!retryConfirmed || !isCurrent()) return;
      await run(buildCommand(fields, true));
    } finally {
      if (activeSignIn.current === token) activeSignIn.current = null;
    }
  };
  const openDirectory = async (directory: string) => {
    const result = await pageApi.openPath(directory);
    if (shouldShowOpenPathError(result)) toast.error(t('subscriptionAccounts.openDirectoryFailed'));
  };
  const renameAccount = async (account: SubscriptionAccountView, currentName: string) => {
    if (busy || inFlight.current) return;
    let nextName = account.label ?? currentName;
    if (
      !(await confirm({
        title: t('settings.providers.pill.rename'),
        content: (
          <SubscriptionAccountNameInput
            initialName={nextName}
            onChange={(next) => {
              nextName = next;
            }}
          />
        ),
        confirmText: t('settings.providers.custom.save'),
        cancelText: t('settings.providers.custom.cancel'),
      }))
    )
      return;
    const trimmed = nextName.trim();
    if (!trimmed) {
      if (account.label) {
        await run({ action: 'configure', providerId, accountId: account.id, label: null });
      }
      return;
    }
    await run({ action: 'configure', providerId, accountId: account.id, label: trimmed });
  };
  const testKey = async (connectionId: string, agent: 'codex' | 'pi') => {
    const key = `${connectionId}:${agent}`;
    if (activeTests.current.has(key)) return;
    activeTests.current.add(key);
    setTesting(new Set(activeTests.current));
    try {
      const result = await pageApi.providerGroup.command({ action: 'account-test', providerId, accountId: connectionId, agent });
      if (!result.ok) toast.error(t(openAiGroupFailureKey(result.code)));
    } catch {
      toast.error(t('subscriptionAccounts.failed'));
    } finally {
      activeTests.current.delete(key);
      setTesting(new Set(activeTests.current));
      await refresh();
    }
  };
  const addButton = (
    <Button
      data-settings-search-action="Add a subscription account or cancel its pending sign-in"
      variant="secondary"
      size="sm"
      disabled={busy && !login.current}
      onClick={() => {
        if (login.current)
          void pageApi.subscriptionAccounts
            .command({ action: 'cancel', providerId, loginKey: login.current })
            .catch(() => toast.error(t('subscriptionAccounts.failed')));
        else void runSignInWithExposure(t('subscriptionAccounts.add'), plugin, (fields, allowRemoteExposure) => ({
          action: 'add',
          providerId,
          loginKey: crypto.randomUUID(),
          ...fields,
          ...(allowRemoteExposure ? { allowRemoteExposure: true } : {}),
        }));
      }}
    >
      {busy ? <Spinner size={13} /> : <Plus size={14} />}
      {login.current ? t('settings.providers.button.cancel') : t('subscriptionAccounts.add')}
    </Button>
  );
  const accounts = view && !isUnusedDefaultSlot(view.accounts) ? view.accounts : [];
  const accountName = (account: (typeof accounts)[number], index: number) =>
    account.label?.trim() || account.identity?.trim() || t('providerGroup.member.accountFallback', { index: index + 1 });
  const balancing = accounts.length > 1;
  const accountsRoute = useAccountsRoute(balancing ? providerId : null);
  const [openChoice, setOpenChoice] = useState<boolean | null>(null);
  const needsAttention = (failed && !view) || (!!view && (accounts.length === 0
    || accounts.some((account) => account.status === 'signed-out' || account.status === 'unavailable' || !!account.authIssue)));
  const [autoOpened, setAutoOpened] = useState(false);
  if (needsAttention && !autoOpened) setAutoOpened(true);
  const expanded = openChoice ?? (autoOpened || accounts.length > 1);
  const summaryNow = Date.now();
  const summaryFamily = plugin ? providerId : kind;
  const antigravity = plugin && isAntigravityProviderId(providerId, providerName);
  const sharedQuotaAccountIds = sharedAntigravityQuotaAccountIds(accounts, antigravity);
  const sectionPool = computeSettingsAccountsPool(accounts, summaryFamily, summaryNow, providerName);
  const memberShareById = new Map(
    (sectionPool?.members ?? []).map((member) => [member.id, member.sharePercent]),
  );
  const summary = accounts.map((account, index) => {
    const model = settingsAccountQuotaModel(accounts, account, summaryFamily, providerName);
    const extracted = extractAccountQuotaState(
      { family: summaryFamily, usage: account.usage, ...(model ? { model } : {}) },
      summaryNow,
    );
    const remaining = extracted?.usableNowPercent ?? null;
    return {
      id: account.id,
      name: account.label || account.identity || t('providerGroup.member.accountFallback', { index: index + 1 }),
      remaining,
    };
  });
  return (
    <section
      {...accountSetting.anchorProps}
      className={cn('border-t border-[var(--border-default)] px-5 [container-type:inline-size]', expanded ? 'py-5' : 'py-3.5')}
      data-testid="subscription-accounts"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-16 font-medium text-[var(--text-primary)]">
            <button
              type="button"
              data-settings-search-action="Expand or collapse the subscription accounts, usage and resets of this provider"
              aria-expanded={expanded}
              onClick={() => setOpenChoice(!expanded)}
              className="-ml-1.5 flex items-center gap-1 rounded-lg px-1.5 py-0.5 text-left transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]"
            >
              <ChevronRight size={14} aria-hidden className={cn('shrink-0 text-[var(--text-tertiary)] transition-transform motion-reduce:transition-none', expanded && 'rotate-90')} />
              {t('subscriptionAccounts.title')}
              {accounts.length > 0 && (
                <span className="ml-1 text-12 font-normal tabular-nums text-[var(--text-tertiary)]">{accounts.length}</span>
              )}
            </button>
          </h3>
          {locationLabel && <span className="text-12 text-[var(--text-secondary)]">{locationLabel}</span>}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {(openAiAccounts || ((plugin ? !!pluginInfo?.separate : providerId !== kind) && accounts.length > 0)) && (
            <MergeProviderButton
              {...(plugin ? { targets: placementTargets } : { kind: providerId !== kind && accounts.length > 0 ? kind : null })}
              providerId={providerId}
              providerName={providerName ?? providerId}
              disabled={busy}
              onDone={() => void refresh()}
              openAiAccounts={openAiAccounts}
            />
          )}
          {dashboard && (
            <Button
              data-settings-search-action="Open the provider usage page"
              variant="secondary"
              tone="quiet"
              size="sm"
              onClick={dashboard.onOpen}
            >
              <ChartNoAxesColumn size={14} />
              {dashboard.label}
            </Button>
          )}
          {(providerId === 'anthropic' || providerId === 'openai') ? (
            <ExistingSubscriptionLogins key={providerId} provider={providerId} disabled={busy}>{addButton}</ExistingSubscriptionLogins>
          ) : (!plugin || pluginMethods.length > 0) && addButton}
        </div>
      </div>
      {!expanded && !view && !failed && (
        <AccountListPlaceholder compact reserve={expectAccounts} label={t('ccAgent.common.loading')} />
      )}
      {!expanded && summary.length > 0 && (
        <button
          type="button"
          data-testid="subscription-accounts-summary"
          data-settings-search-action="Expand the subscription accounts of this provider"
          aria-expanded={false}
          onClick={() => setOpenChoice(true)}
          className="mt-1.5 flex w-full flex-wrap items-center gap-x-4 gap-y-1 rounded-lg text-left text-12 leading-[1.4] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]"
        >
          {summary.map((item) => (
            <span key={item.id} className="flex min-w-0 items-center gap-1.5 text-[var(--text-secondary)]">
              <span className="min-w-0 [overflow-wrap:anywhere]">{item.name}</span>
              {item.remaining !== null && (
                <span className={cn('shrink-0 tabular-nums', QUOTA_TEXT_COLOR_CLASSES[quotaSeverity(100 - Math.round(item.remaining))] ?? 'text-[var(--text-tertiary)]')}>
                  {t('quotaCard.remainingPercent', { percent: remainingPercentLabel(item.remaining) })}
                </span>
              )}
            </span>
          ))}
          {sharedQuotaAccountIds.size > 0 && (
            <span
              data-testid="subscription-accounts-summary-shared-quota"
              className="w-full text-12 text-[var(--text-secondary)]"
            >
              {t('chat.errorExplain.usageLimit.cause2')}
            </span>
          )}
        </button>
      )}
      <div data-testid="subscription-accounts-body" className={expanded ? undefined : 'hidden'}>
      {failed && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <p role="alert" className="text-12 text-[var(--text-danger)]">
            {t('subscriptionAccounts.failed')}
          </p>
          <Button data-settings-search-action="Retry reading local subscription accounts" variant="secondary" size="sm" loading={refreshing && retrying.current?.retryStatus === true} disabled={refreshing || busy} onClick={() => void retry({ retryStatus: true })}>
            {t('commonUi.retry')}
          </Button>
        </div>
      )}
      {expanded && !view && !failed && (
        <AccountListPlaceholder reserve={expectAccounts} label={t('ccAgent.common.loading')} />
      )}
      {defaultUsage && !view && failed && (
        <div data-testid="provider-usage-module" className="-mx-4 mt-3">
          {defaultUsage}
        </div>
      )}
      {view && accounts.length > 0 && (
        <>
          {balancing && <RouteStrategyControl strategy={view.strategy} providerId={providerId} disabled={busy} routedBy={accountsRoute?.name}
            onChange={(strategy) => void run({ action: 'configure', providerId, strategy })} />}
          <PoolQuotaSummaryBanner pool={sectionPool} nowMs={summaryNow} />
          <QuotaWindowSubgridContext.Provider value={true}>
            <SortableSettingsRows
              items={accounts}
              getId={(account) => account.id}
              nameOf={accountName}
              onReorder={(accountIds) => run({ action: 'reorder', providerId, accountIds })}
              canMove={accountsRoute ? () => false : undefined}
              busy={busy}
              listClassName={cn(
                'mt-4 grid gap-x-4 divide-y divide-[var(--border-default)] border-t border-[var(--border-default)]',
                QUOTA_WINDOW_COLUMNS,
              )}
              rowClassName="provider-account-sortable-row col-span-full grid grid-cols-subgrid [&>*]:col-span-full"
              renderRow={(account, index, handle) => {
                const identity = account.identity?.trim() || '';
                const name = accountName(account, index);
                const plan = account.apiKey ? t('settings.providers.custom.fields.apiKey') : plugin ? account.plan :
                  kind === 'openai'
                    ? formatCodexPlanLabel(account.planType ?? account.plan)
                    : formatClaudeSubscriptionPlanLabel(account.plan, account.planTier, account.planDisplayName);
                const usage = plugin
                  ? account.usage?.plugin
                    ? pluginEngineUsageAccount(account.usage.plugin, {
                      title: t('quotaCard.usageTitle'), now: Date.now(), language: locale ?? 'en', t,
                    })
                    : null
                  : buildSubscriptionAccountUsageCard(
                    account.usage,
                    t,
                    Date.now(),
                    locale,
                  );
                const running = t('providerGroup.member.runningCount', { count: account.running });
                const codexErrorKey = account.codexErrorReason && codexAccountErrorKeys.get(account.codexErrorReason);
                const state = account.authIssue === 'account-mismatch' && account.signedInIdentity
                  ? t('subscriptionAccounts.loginSignedInAs', { identity: account.signedInIdentity })
                  : account.authIssue === 'claude-account-mismatch' || account.authIssue === 'account-mismatch'
                  ? t('subscriptionAccounts.loginIdentityMismatchStatus')
                  : account.authIssue === 'verification-required'
                  ? t('subscriptionAccounts.verificationRequiredStatus')
                  : account.authIssue === 'claude-token-account-mismatch'
                  ? t('subscriptionAccounts.longLivedToken.mismatchStatus')
                  : account.paused
                  ? t('providerGroup.member.status.paused')
                  : statusReadOnly && account.status === 'unavailable'
                  ? t('subscriptionAccounts.statusUnconfirmed')
                  : account.status === 'ready'
                    ? account.running > 0
                      ? running
                      : t('providerGroup.member.status.idle')
                    : t(
                        `subscriptionAccounts.${account.status === 'signed-out' ? 'signedOut' : account.status}`,
                      );
                const status =
                  account.running > 0 && (account.paused || account.status !== 'ready')
                    ? `${state} · ${running}`
                    : state;
                const connected = account.status === 'ready' || account.status === 'limited';
                const expiresAt = account.loginExpiresAt ? Date.parse(account.loginExpiresAt) : NaN;
                const remaining = expiresAt - Date.now();
                const expiryKnown = Number.isFinite(expiresAt);
                const token = !plugin && kind === 'anthropic' ? account.longLivedToken : undefined;
                const tokenExpiresAt = token?.expiresAt ? Date.parse(token.expiresAt) : NaN;
                const tokenRemaining = tokenExpiresAt - Date.now();
                const tokenExpiryKnown = Number.isFinite(tokenExpiresAt);
                const formatDate = (value: number) => new Intl.DateTimeFormat(
                  isClassicalLocale(locale) ? modernLocaleOf(locale) : locale, { dateStyle: 'medium', timeStyle: 'short' },
                ).format(value);
                const tokenText = !token ? '' : !tokenExpiryKnown
                  ? t('subscriptionAccounts.longLivedToken.active')
                  : tokenRemaining <= 0
                    ? t('subscriptionAccounts.longLivedToken.mayHaveExpired')
                    : t('subscriptionAccounts.longLivedToken.expiresInDays', { days: Math.ceil(tokenRemaining / 86_400_000) });
                const tokenDetail = !token ? '' : [
                  tokenExpiryKnown ? t('subscriptionAccounts.longLivedToken.detailExpiry', { date: formatDate(tokenExpiresAt) }) : '',
                  t(token.storedLogin ? 'subscriptionAccounts.longLivedToken.detailLoginActive'
                    : 'subscriptionAccounts.longLivedToken.detailLoginEnded'),
                  token.verification === 'pending' ? t('subscriptionAccounts.longLivedToken.detailPending') : '',
                  token.settingsOnly ? t('subscriptionAccounts.longLivedToken.detailSettingsOnly') : '',
                ].filter(Boolean).join(' ');
                const tokenExpiring = tokenExpiryKnown && tokenRemaining <= 30 * 86_400_000;
                const changeToken = (action: 'token-login' | 'token-remove') => {
                  const creating = action === 'token-login';
                  void confirm({
                    title: t(creating ? 'subscriptionAccounts.longLivedToken.confirmTitle'
                      : 'subscriptionAccounts.longLivedToken.removeTitle', { name }),
                    description: t(creating ? 'subscriptionAccounts.longLivedToken.confirmDescription'
                      : 'subscriptionAccounts.longLivedToken.removeDescription'),
                    confirmText: t(creating ? 'subscriptionAccounts.longLivedToken.confirmAction'
                      : 'subscriptionAccounts.longLivedToken.removeAction'),
                    ...(creating ? {} : { confirmVariant: 'destructive' as const }),
                  }).then((ok) => {
                    if (!ok) return;
                    void run(creating
                      ? { action, providerId, accountId: account.id, loginKey: crypto.randomUUID() }
                      : { action, providerId, accountId: account.id });
                  });
                };
                const expiring = !token && expiryKnown && remaining <= 7 * 86_400_000;
                const expiryText = !expiryKnown
                  ? t('subscriptionAccounts.loginExpiryUnknown')
                  : remaining <= 0
                    ? t('subscriptionAccounts.loginMayHaveExpired')
                    : remaining <= 86_400_000
                      ? t('subscriptionAccounts.loginExpiresSoon')
                      : t('subscriptionAccounts.loginExpiresInDays', { days: Math.ceil(remaining / 86_400_000) });
                const expiryDetail = expiryKnown ? t('subscriptionAccounts.loginExpiryDetail', {
                  date: formatDate(expiresAt),
                }) : expiryText;
                const switchTo = plugin && isAntigravityProviderId(providerId) && account.authIssue === 'account-mismatch'
                  && isSwitchableAccountIdentity(identity) && isSwitchableAccountIdentity(account.signedInIdentity)
                  && identity.toLowerCase() !== account.signedInIdentity.toLowerCase()
                  ? account.signedInIdentity : undefined;
                const signIn = async () => {
                  if (switchTo) {
                    const accepted = await confirm({
                      title: t('subscriptionAccounts.switchAccount'),
                      description: t('subscriptionAccounts.switchAccountDetail', { previous: identity, current: switchTo }),
                      textClassName: '[overflow-wrap:anywhere]',
                      confirmText: t('subscriptionAccounts.useSignedIn'),
                      autoFocusConfirm: false,
                    });
                    if (accepted) void run({
                      action: 'accept-sign-in', providerId, accountId: account.id,
                      previousIdentity: identity, signedInIdentity: switchTo,
                    });
                    return;
                  }
                  void runSignInWithExposure(
                    t('subscriptionAccounts.loginAccountAria', { name }),
                    plugin && (!account.identity || (!account.accountKey && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(account.identity))),
                    (fields, allowRemoteExposure) => ({
                      action: 'login',
                      providerId,
                      accountId: account.id,
                      loginKey: crypto.randomUUID(),
                      ...fields,
                      ...(allowRemoteExposure ? { allowRemoteExposure: true } : {}),
                    }),
                  );
                };
                const identityOnly = plugin && pluginMethods.length === 0;
                const resetScope = account.codexResetProviderId ?? codexResetScope(account.id);
                const resetNode = !plugin && kind === 'openai' && connected && !account.apiKey ? (
                  <AccountResetCredits key={`${resetScope}:${account.identity ?? ''}`} scope={resetScope} />
                ) : null;
                const capacityNode =
                  connected && !account.apiKey && account.capacity?.length ? (
                    <SubscriptionCapacityStrip estimates={account.capacity} locale={locale} />
                  ) : null;
                const quotaPending = refreshing && retrying.current?.refreshUsageAccountId === account.id;
                const quotaTimedOut = account.usageRefreshTimedOut && !quotaPending;
                const canRefreshQuota = !statusReadOnly && view?.pluginEngine?.canRefreshUsage
                  && account.status !== 'signed-out' && !account.authIssue;
                const usageNode =
                  usage ? (
                    <QuotaHoverCard variant="embedded" hideIdentity account={usage}
                      updatedAtLabel={(quotaTimedOut || quotaPending) && usage.updatedAt
                        ? t('providerShare.insights.updated', { time: formatDate(usage.updatedAt) }) : undefined}>
                      {capacityNode}
                      {resetNode}
                    </QuotaHoverCard>
                  ) : resetNode;
                return (
                  <div
                    data-testid="subscription-account"
                    className={cn(
                      'col-span-full grid grid-cols-subgrid pt-4 [&>*]:col-span-full',
                      usageNode ? 'pb-1' : 'pb-4',
                    )}
                  >
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                      <div
                        className={cn(
                          'flex min-w-[min(180px,100%)] flex-1 items-center gap-3',
                          account.paused && 'opacity-60',
                        )}
                      >
                        {handle && <span className="-mr-2 flex shrink-0">{handle}</span>}
                        <span
                          aria-hidden="true"
                          className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--text-secondary)]"
                        >
                          <UserRound size={16} />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex min-w-0 items-center gap-2">
                            <span
                              title={name}
                              className="min-w-0 truncate text-13 font-medium text-[var(--text-primary)]"
                            >
                              {name}
                            </span>
                            {plan && <AccountTag>{plan}</AccountTag>}
                            {sectionPool?.hasWeightedCapacity && (memberShareById.get(account.id) ?? 0) > 0 && (
                              <AccountTag>
                                {t('modelGroups.balance.memberShare', { percent: memberShareById.get(account.id)! })}
                              </AccountTag>
                            )}
                            {token && <AccountTag>{t('subscriptionAccounts.longLivedToken.tag')}</AccountTag>}
                          </div>
                          <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 text-12 text-[var(--text-secondary)]">
                            {account.label && identity && identity !== name && (
                              <span title={identity} className="min-w-0 truncate">{identity}</span>
                            )}
                            <span className="inline-flex min-w-0 items-center gap-1.5">
                              <span
                                aria-hidden="true"
                                className="size-1.5 shrink-0 rounded-full"
                                style={{
                                  background: account.paused
                                    ? 'var(--remote-status-disconnected)'
                                    : statusDot[account.status],
                                }}
                              />
                              <span title={status} className="min-w-0 truncate">{status}</span>
                            </span>
                            {!plugin && kind === 'anthropic' && connected && (
                              <Tip text={token ? tokenDetail : expiryDetail}>
                                <span
                                  data-testid={token ? 'subscription-account-token-expiry' : undefined}
                                  className={cn('min-w-0', (token ? tokenExpiring : expiring) && 'text-[var(--warning-fg)]')}
                                >
                                  {token ? tokenText : expiryText}
                                </span>
                              </Tip>
                            )}
                            {!identityOnly && account.authIssue !== 'claude-token-account-mismatch'
                              && (account.status === 'signed-out' || (!plugin && kind === 'anthropic' && connected && expiring)) && (
                              <Button
                                data-settings-search-action="Sign in again to this subscription account"
                                variant="secondary"
                                tone="quiet"
                                size="sm"
                                disabled={busy || account.running > 0}
                                aria-label={switchTo ? t('subscriptionAccounts.switchAccount') : t('subscriptionAccounts.loginAccountAria', { name })}
                                onClick={signIn}
                              >
                                {t(switchTo ? 'subscriptionAccounts.switchAccount' : 'subscriptionAccounts.loginAgain')}
                              </Button>
                            )}
                            {account.authIssue === 'verification-required' && account.verificationUrl && (
                              <Tip text={t('subscriptionAccounts.verifyAccountDetail')}>
                                <Button
                                  data-settings-search-action="Verify this subscription account in the browser"
                                  variant="secondary"
                                  tone="quiet"
                                  size="sm"
                                  aria-label={t('subscriptionAccounts.verifyAccountAria', { name })}
                                  onClick={() => {
                                    if (!statusReadOnly) verifying.current = account.id;
                                    void pageApi.openExternal(account.verificationUrl!);
                                  }}
                                >
                                  {t('subscriptionAccounts.verifyAccount')}
                                </Button>
                              </Tip>
                            )}
                            {!statusReadOnly && account.status === 'unavailable' && !account.apiKey && account.authIssue !== 'verification-required' && (
                              <Button data-settings-search-action="Retry reading this unavailable subscription account" variant="secondary" tone="quiet" size="sm"
                                loading={refreshing && retrying.current?.retryStatus === account.id} disabled={refreshing || busy} onClick={() => void retry({ retryStatus: account.id })}>
                                {t('commonUi.retry')}
                              </Button>
                            )}
                          </div>
                          {localHost && codexErrorKey && (
                            <p className="mt-0.5 text-12 text-[var(--text-secondary)]">{t(codexErrorKey)}</p>
                          )}
                          {localHost && account.status === 'signed-out' && account.authIssue === 'codex-provider-managed-auth' && (
                            <p className="mt-0.5 text-12 text-[var(--text-secondary)]">
                              {t('subscriptionAccounts.providerManagedAuthRow')}
                            </p>
                          )}
                          {sharedQuotaAccountIds.has(account.id) && (
                            <p
                              data-testid="subscription-account-shared-quota"
                              className="mt-0.5 text-12 text-[var(--text-secondary)]"
                            >
                              {t('chat.errorExplain.usageLimit.cause2')}
                            </p>
                          )}
                        </div>
                      </div>
                      {!identityOnly && <div className="ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-2">
                        <Select
                          {...accountSetting.controlProps}
                          label={t('providerGroup.member.limitAria', { name })}
                          value={concurrencyLimitOptionValue(account)}
                          disabled={busy}
                          size="compact"
                          width="xs"
                          options={CONCURRENCY_LIMIT_OPTIONS.map((value) => ({
                            value,
                            label:
                              value === CONCURRENCY_LIMIT_UNLIMITED
                                ? t('providerGroup.member.limitUnlimited')
                                : t('providerGroup.member.limitOption', { count: Number(value) }),
                          }))}
                          onValueChange={(value) =>
                            void run({
                              action: 'configure',
                              providerId,
                              accountId: account.id,
                              limit: concurrencyLimitFromOption(value),
                            })
                          }
                        />
                        {balancing && view.strategy === 'weighted' && (
                          <Select
                            {...accountSetting.controlProps}
                            label={t('providerGroup.member.weightAria', { name })}
                            value={String(account.weight)}
                            disabled={busy}
                            size="compact"
                            width="xs"
                            options={[1, 2, 3, 5, 10, 20, 50, 100].map((weight) => ({
                              value: String(weight),
                              label: t('providerGroup.member.weightOption', { weight }),
                            }))}
                            onValueChange={(value) =>
                              void run({
                                action: 'configure',
                                providerId,
                                accountId: account.id,
                                weight: Number(value),
                              })
                            }
                          />
                        )}
                        <Switch
                          {...accountSetting.controlProps}
                          checked={!account.paused}
                          disabled={busy}
                          aria-label={t('providerGroup.member.assignAria', { name })}
                          onCheckedChange={(checked) =>
                            void run({
                              action: 'configure',
                              providerId,
                              accountId: account.id,
                              paused: !checked,
                            })
                          }
                        />
                        {account.apiKey?.checks.map(check => {
                          const connectionId = account.apiKey!.connectionId;
                          const pending = testing.has(`${connectionId}:${check.agent}`);
                          const test = t('settings.providers.custom.test.button');
                          const engine = check.agent === 'pi' ? 'Pi' : 'Codex';
                          const label = account.apiKey!.checks.length > 1 ? `${test} · ${engine}` : test;
                          return <Button key={check.agent} data-settings-search-action="Test this pool API key on the selected engine" variant="secondary" tone="quiet" size="sm" loading={pending}
                            aria-label={`${label} · ${name}`} disabled={pending || busy}
                            onClick={() => void testKey(connectionId, check.agent)}>
                            {label}
                          </Button>;
                        })}
                        {account.apiKey?.connectionId !== providerId && <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Tip side="bottom" text={t('providerGroup.member.moreAria', { name })}>
                              <Button
                                data-settings-search-action="Open sign-in, folder and removal actions for this subscription account"
                                variant="secondary"
                                tone="quiet"
                                size="sm"
                                className="-mx-2 w-7 px-0"
                                aria-label={t('providerGroup.member.moreAria', { name })}
                              >
                                <MoreHorizontal size={16} />
                              </Button>
                            </Tip>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            {!account.apiKey && <>
                            <DropdownMenuItem
                              disabled={busy}
                              onSelect={() => void renameAccount(account, name)}
                            >
                              <Pencil size={18} className="mr-2.5" />
                              {t('settings.providers.pill.rename')}
                            </DropdownMenuItem>
                            {account.label && (
                              <DropdownMenuItem
                                disabled={busy}
                                onSelect={() =>
                                  void run({
                                    action: 'configure',
                                    providerId,
                                    accountId: account.id,
                                    label: null,
                                  })
                                }
                              >
                                <RotateCcw size={18} className="mr-2.5" />
                                {t('settings.providers.menu.resetName')}
                              </DropdownMenuItem>
                            )}
                            <DropdownMenuItem
                              disabled={busy || account.running > 0}
                              onSelect={signIn}
                            >
                              <LogIn size={18} className="mr-2.5" />
                              {t(
                                switchTo ? 'subscriptionAccounts.switchAccount'
                                  : account.status === 'ready' || account.status === 'limited'
                                  ? 'subscriptionAccounts.loginAgain'
                                  : 'subscriptionAccounts.login',
                              )}
                            </DropdownMenuItem>
                            {!plugin && kind === 'anthropic' && (connected || token) && (
                              <DropdownMenuItem disabled={busy} onSelect={() => changeToken('token-login')}>
                                <KeyRound size={18} className="mr-2.5" />
                                {t(token ? 'subscriptionAccounts.longLivedToken.renew' : 'subscriptionAccounts.longLivedToken.use')}
                              </DropdownMenuItem>
                            )}
                            {token && (
                              <DropdownMenuItem disabled={busy} onSelect={() => changeToken('token-remove')}>
                                <CircleSlash size={18} className="mr-2.5" />
                                {t('subscriptionAccounts.longLivedToken.remove')}
                              </DropdownMenuItem>
                            )}
                            <DropdownMenuItem
                              title={account.directory}
                              aria-label={t('subscriptionAccounts.openDirectory')}
                              aria-describedby={!plugin && kind === 'anthropic' ? `${directoryHintId}-${account.id}` : undefined}
                              onSelect={() => void openDirectory(account.directory)}
                            >
                              <FolderOpen size={18} className="mr-2.5 shrink-0" />
                              <div className="min-w-0">
                                <div>{t('subscriptionAccounts.openDirectory')}</div>
                                {!plugin && kind === 'anthropic' && (
                                  <p id={`${directoryHintId}-${account.id}`} className="mt-1 max-w-64 whitespace-normal text-12 font-normal text-[var(--text-secondary)]">
                                    {t('subscriptionAccounts.claudeSettingsDirectoryHint')}
                                  </p>
                                )}
                              </div>
                            </DropdownMenuItem>
                            <MoveAccountMenu
                              targets={placementTargets}
                              canTakeOut={plugin ? !pluginInfo?.separate || accounts.length > 1 : providerId === kind || accounts.length > 1}
                              disabled={busy}
                              onMove={(target) => void moveAccount({ id: account.id, name }, target)}
                            />
                            <DropdownMenuSeparator /></>}
                            <DropdownMenuItem
                              variant="danger"
                              disabled={busy || account.running > 0}
                              onSelect={() => {
                                void confirm({
                                  title: t('subscriptionAccounts.removeTitle', { name }),
                                  description: t(account.apiKey ? 'openAiAccountGroup.removeDescription' : 'subscriptionAccounts.removeDescription'),
                                  confirmText: t('subscriptionAccounts.remove'),
                                  confirmVariant: 'destructive',
                                }).then((ok) => {
                                  if (ok)
                                    void run({
                                      action: 'remove',
                                      providerId,
                                      accountId: account.id,
                                    });
                                });
                              }}
                            >
                              <CircleMinus size={18} className="mr-2.5" />
                              {t('subscriptionAccounts.remove')}
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>}
                      </div>}
                    </div>
                    {account.apiKey?.checks.flatMap(check => check.result ? [
                      <p key={check.agent} role="status" className="mt-1 text-12 text-[var(--text-secondary)]">
                        {check.result.ok ? t('openAiAccountGroup.testPassed')
                          : check.blocked && check.result.billingCode ? t('openAiAccountGroup.billingPaused') : t(openAiGroupFailureKey(check.result.code))}
                      </p>,
                    ] : [])}
                    {canRefreshQuota && (quotaPending || quotaTimedOut || !hasPluginQuotaReading(account, summaryNow)) && (
                      <div className="mt-2 flex items-center gap-2 text-12 text-[var(--text-secondary)] [@container(min-width:440px)]:ml-7">
                        <span role="status">{quotaPending ? t('subscriptionAccounts.readingUsage')
                          : quotaTimedOut ? t('subscriptionAccounts.usageTimedOut') : null}</span>
                        <Button data-settings-search-action="Refresh remaining usage for this subscription account" variant="secondary" tone="quiet" size="sm"
                          loading={quotaPending} disabled={refreshing || busy}
                          onClick={() => void retry({ refreshUsageAccountId: account.id })}>
                          {t(quotaTimedOut ? 'commonUi.retry' : 'subscriptionAccounts.refreshUsage')}
                        </Button>
                      </div>
                    )}
                    {usageNode && (
                      <div
                        data-testid="subscription-account-usage"
                        className={cn(
                          '-mx-4 mt-1 grid grid-cols-subgrid [@container(min-width:440px)]:ml-7 [&>*]:col-span-full',
                          account.paused && 'opacity-60',
                        )}
                      >
                        {usageNode}
                      </div>
                    )}
                  </div>
                );
              }}
            />
          </QuotaWindowSubgridContext.Provider>
        </>
      )}
      </div>
    </section>
  );
}
