import { app, Notification } from 'electron';
import { QUOTA_PANEL_DESIGN } from '../../shared/quotaPanelDesign.js';
import { dismissLocalDesktopNotification, showLocalDesktopNotification } from '../localDesktopNotification.js';
import { isLocalPrivacyScreenActive } from '../remote-desktop/privacyScreenPresence.js';

import type {
  MenubarGate,
  MenubarHelperMessage,
  MenubarSettings,
  MenubarSettingsPatch,
  MenubarView,
} from '../../shared/menubarQuota.js';
import { getAgentIslandService } from '../agent-island/service.js';
import { getActiveAppSession, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../appSessionState.js';
import { onAuthStateChange } from '../authManager.js';
import {
  focusMainWindow,
  openMainWindowBillingTopUp,
  openMainWindowSession,
  openMainWindowDeviceManagement,
  openMainWindowVoiceSettings,
} from '../deepLink.js';
import { getActiveControllers } from '../device-link/dispatch.desktop.js';
import { deviceName } from '../device-link/deviceName.js';
import { getSelfDeviceId } from '../device-link/index.js';
import { getResolvedMainLocale, mainStringKeysUnder, rawMainString } from '../i18n.desktop.js';
import { OverrideSettingsError } from '../maker-host/override-settings-file.js';
import { createLogger } from '../logger.js';
import { workdirDiagnosticErrorCode } from '../workdirDiagnostics.js';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  pluginEngineKeyFromProviderId,
} from '../../shared/pluginEngines.js';
import { inspectAppDefaultModel } from '../maker-ipc/appDefaultModelControl.js';
import { listPluginEngineViews } from '../maker-ipc/pluginEnginesIpc.js';
import { applyNewMakerDraftRoute } from '../maker-ipc/register.js';
import { getDesktopNotificationsEnabled } from '../notificationService.js';
import { emptyMenubarInputs } from '../menubar/collect.js';
import { MENUBAR_HARNESS_LOGOS } from '../menubar/logos.js';
import { buildMenubarActivities } from '../menubar/activity.js';
import { menubarDeviceIconPrefs } from '../menubar/deviceIcons.js';
import { buildMenubarDevices } from '../menubar/devices.js';
import { buildMenubarView, isLowOnEverything, orderSources, type MenubarBuildInput } from '../menubar/snapshot.js';
import { buildMenubarUiStrings, createMenubarTranslate } from '../menubar/strings.js';
import { currentLedgerCurrency } from '../usage/ledgerCurrency.js';
import { getQuotaOverviewService, type QuotaOverviewBuild, type QuotaOverviewService } from './service.js';

const log = createLogger('quota-panel');

const HOVER_CARD_KEEP_WARM_MS = 3 * 60_000;
const HOVER_CARD_REFRESH_MIN_MS = 60_000;

export type QuotaPanelCommand = Exclude<MenubarHelperMessage, { type: 'ready' } | { type: 'error' }>;

export interface QuotaPanelPresenter {
  publish(view: MenubarView): void;
  open(): void;
}

export interface QuotaPanelDeps {
  hoverCard?: boolean;
  openNewTask(): void;
  onSettingsChanged?(settings: MenubarSettings): void;
  overview?: QuotaOverviewService;
}

const running = new Set<QuotaPanelController>();

export function refreshQuotaPanelsControlState(): void {
  for (const panel of running) panel.refreshControlState();
}

export class QuotaPanelController {
  private readonly overview: QuotaOverviewService;
  private started = false;
  private lastView: MenubarView | null = null;
  private deviceDirectory: QuotaOverviewBuild['devices'] = null;
  private wasLow: boolean | null = null;
  private lowNotification: Notification | null = null;
  private disposers: (() => void)[] = [];
  private panelOpen = false;
  private warmUntilMs = 0;
  private warmTimer: ReturnType<typeof setTimeout> | null = null;
  private openRefreshedAtMs = -Infinity;
  private releaseOverview: (() => void) | null = null;
  private viewOwnerId: string | null = null;
  private cachedSources: { ownerId: string | null; sources: MenubarBuildInput['sources'] } | null = null;

  constructor(private readonly presenter: QuotaPanelPresenter, private readonly deps: QuotaPanelDeps) {
    this.overview = deps.overview ?? getQuotaOverviewService();
  }

  get settings(): MenubarSettings {
    return this.overview.settings;
  }

  updateSettings(patch: MenubarSettingsPatch): MenubarSettings {
    const settings = this.overview.updateSettings(patch);
    this.syncHold();
    this.deps.onSettingsChanged?.(settings);
    return settings;
  }

  get view(): MenubarView | null {
    return this.lastView;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.wasLow = null;
    running.add(this);
    this.disposers.push(this.overview.subscribe((build) => this.publish(build)));
    const island = getAgentIslandService();
    if (island) this.disposers.push(island.subscribeTaskOverview(() => this.publishTaskOverview()));
    this.disposers.push(
      onAppSessionInvalidated(() => this.publishUnavailableOverview()),
      onAuthStateChange(() => {
        if (this.overview.latest()) return;
        if (this.releaseOverview || getActiveAppSession().dataOwnerId !== this.viewOwnerId) this.publishUnavailableOverview();
      }),
    );
    if (this.deps.hoverCard) this.keepWarm();
    else this.syncHold();
    const current = this.overview.latest();
    if (current) this.publish(current);
  }

  private keepWarm(): void {
    this.warmUntilMs = Date.now() + HOVER_CARD_KEEP_WARM_MS;
    if (this.warmTimer) clearTimeout(this.warmTimer);
    this.warmTimer = setTimeout(() => {
      this.warmTimer = null;
      this.syncHold();
    }, HOVER_CARD_KEEP_WARM_MS);
    this.syncHold();
  }

  private syncHold(): void {
    const wanted = this.started && (
      !this.deps.hoverCard || this.panelOpen || Date.now() < this.warmUntilMs
      || this.overview.settings.lowAlert
    );
    if (wanted === (this.releaseOverview !== null)) return;
    if (wanted) {
      this.wasLow = null;
      this.releaseOverview = this.overview.acquire();
    } else {
      this.releaseOverview?.();
      this.releaseOverview = null;
    }
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.panelOpen = false;
    this.warmUntilMs = 0;
    if (this.warmTimer) clearTimeout(this.warmTimer);
    this.warmTimer = null;
    running.delete(this);
    for (const dispose of this.disposers.splice(0)) {
      try {
        dispose();
      } catch {
      }
    }
    this.syncHold();
    this.overview.setInteractive(false);
    this.lastView = null;
    this.viewOwnerId = null;
    this.cachedSources = null;
    if (this.lowNotification) dismissLocalDesktopNotification(this.lowNotification);
  }

  refreshControlState(): void {
    if (!this.started || !this.lastView || this.lastView.gate) return;
    const control = this.controlState();
    if (
      this.lastView.remotelyControlled === control.remotelyControlled
      && JSON.stringify(this.lastView.devices) === JSON.stringify(control.devices)
      && JSON.stringify(this.lastView.deviceIcons) === JSON.stringify(control.deviceIcons)
    ) return;
    this.show({ ...this.lastView, ...control });
  }

  handle(command: QuotaPanelCommand): void {
    switch (command.type) {
      case 'panel':
        if (!this.started) return;
        this.panelOpen = command.open;
        if (command.open) {
          this.publishTaskOverview();
          this.syncHold();
          const now = Date.now();
          const refresh = !this.deps.hoverCard || now - this.openRefreshedAtMs >= HOVER_CARD_REFRESH_MIN_MS;
          if (refresh) this.openRefreshedAtMs = now;
          this.overview.setInteractive(true, refresh);
        } else {
          this.overview.setInteractive(false);
          if (this.deps.hoverCard) this.keepWarm();
        }
        return;
      case 'refresh':
        this.overview.refresh(true);
        return;
      case 'open-app':
        showMainWindow();
        return;
      case 'open-session':
        if (this.lastView?.activities?.some(row => row.sessionId === command.sessionId)) {
          getAgentIslandService()?.openTaskOverviewSession(command.sessionId);
        } else {
          openMainWindowSession(command.sessionId);
        }
        return;
      case 'detail-action':
        void this.runDetailAction(command.sourceId);
        return;
      case 'open-provider-settings':
        openMainWindowVoiceSettings('providers');
        return;
      case 'open-device-management':
        openMainWindowDeviceManagement();
        return;
      case 'settings':
        this.updateSettings(command.patch);
        return;
      case 'source-visibility':
      case 'source-move':
        this.editSource(command);
        return;
    }
  }

  private editSource(edit: Extract<QuotaPanelCommand, { type: 'source-visibility' | 'source-move' }>): void {
    const view = this.lastView;
    const ownerId = getActiveAppSession().dataOwnerId;
    if (!view || view.gate || this.viewOwnerId !== ownerId) return;
    const sources = this.overview.latest()?.input.sources
      ?? (this.cachedSources?.ownerId === ownerId ? this.cachedSources.sources : null);
    if (!sources) return;
    const { settings } = this;
    const { ordered, isHidden } = orderSources(sources, settings);
    const ids = ordered.map(source => source.id);
    const from = ids.indexOf(edit.id);
    try {
      if (from >= 0 && edit.type === 'source-visibility') {
        if (edit.visible || ordered.some(source => source.id !== edit.id && !isHidden(source))) {
          const hidden = settings.hidden.filter(id => id !== edit.id);
          const shown = settings.shown.filter(id => id !== edit.id);
          (edit.visible ? shown : hidden).push(edit.id);
          this.updateSettings({ hidden, shown });
        }
      } else if (from >= 0 && edit.type === 'source-move') {
        const to = from + edit.offset;
        if (to >= 0 && to < ids.length) {
          [ids[from], ids[to]] = [ids[to]!, ids[from]!];
          this.updateSettings({ order: [...ids, ...settings.order.filter(id => !ids.includes(id))] });
        }
      }
    } catch (error) {
      log.warn('quota source setting was not saved', {
        stage: 'source-settings-save',
        code: sourceSettingErrorCode(error),
      });
    }
    const current = orderSources(sources, this.settings);
    const rows = new Map(view.manage.map(row => [row.id, row]));
    this.show({ ...view, settings: this.settings, manage: current.ordered.flatMap(source => {
      const row = rows.get(source.id);
      return row ? [{ ...row, hidden: current.isHidden(source) }] : [];
    }) });
  }

  private show(view: MenubarView): void {
    this.lastView = { ...view, presentation: QUOTA_PANEL_DESIGN };
    this.presenter.publish(this.lastView);
  }

  private publish(build: QuotaOverviewBuild): void {
    const gate = build.view.gate ?? undefined;
    this.viewOwnerId = build.ownerId;
    this.cachedSources = build.view.gate ? null : { ownerId: build.ownerId, sources: build.input.sources };
    this.deviceDirectory = build.devices ?? null;
    this.show({ ...build.view, ...this.taskOverview(gate), ...this.controlState(gate) });
    if (gate) {
      this.wasLow = null;
      return;
    }
    this.updateLowAlert(isLowOnEverything(build.input), build.input);
  }

  private publishUnavailableOverview(): void {
    if (!this.started) return;
    const nowMs = Date.now();
    const locale = getResolvedMainLocale();
    const raw = (key: string) => rawMainString(key, locale);
    const view = buildMenubarView({
      ...emptyMenubarInputs(nowMs, ''), nowMs, locale,
      moneySymbol: currentLedgerCurrency() === 'CNY' ? '¥' : '$', settings: this.settings,
      harnessLogos: MENUBAR_HARNESS_LOGOS,
      uiStrings: buildMenubarUiStrings(mainStringKeysUnder('menubar.ui'), raw, locale),
      t: createMenubarTranslate(locale, raw),
      ...(!getActiveAppSession().dataOwnerId ? { gate: 'sign-in' as const } : {}),
    });
    this.wasLow = null;
    this.viewOwnerId = getActiveAppSession().dataOwnerId;
    this.cachedSources = null;
    this.deviceDirectory = null;
    this.show({ ...view, ...this.taskOverview('sign-in'), ...this.controlState('sign-in') });
  }

  private controlState(gate?: MenubarGate): Pick<MenubarView, 'remotelyControlled' | 'devices' | 'deviceIcons'> {
    if (gate) return { remotelyControlled: false, devices: [], deviceIcons: {} };
    const controllers = getActiveControllers();
    const locale = getResolvedMainLocale();
    const { devices, deviceIcons } = buildMenubarDevices({
      directory: this.deviceDirectory ?? null,
      controllers,
      selfName: deviceName(),
      selfPlatform: process.platform,
      selfDeviceId: getSelfDeviceId(),
      iconPrefs: menubarDeviceIconPrefs(getActiveAppSession()),
      privacy: this.overview.settings.privacy,
      t: createMenubarTranslate(locale, key => rawMainString(key, locale)),
    });
    return { remotelyControlled: controllers.length > 0, devices, deviceIcons };
  }

  private taskOverview(gate?: MenubarGate): Required<Pick<MenubarView, 'activities' | 'attentionCount'>> {
    const locale = getResolvedMainLocale();
    const activities = gate ? [] : buildMenubarActivities(
      getAgentIslandService()?.getTaskOverview() ?? [], this.overview.settings.privacy,
      createMenubarTranslate(locale, key => rawMainString(key, locale)),
      rawMainString('bots.groupChat.mask.catchup.main', locale) ?? undefined,
    );
    return { activities, attentionCount: activities.filter(row => row.attention).length };
  }

  private publishTaskOverview(): void {
    if (!this.started || !this.lastView || this.lastView.gate || isAppSessionBoundaryPending()) return;
    const overview = this.taskOverview();
    const previousRows = this.lastView.activities ?? [];
    if (!this.panelOpen && this.lastView.attentionCount === overview.attentionCount
      && overview.activities.length === previousRows.length
      && overview.activities.every((row, i) => {
        const previous = previousRows[i]!;
        return row.sessionId === previous.sessionId && row.phase === previous.phase && row.attention === previous.attention
          && (row.phase === 'running' && !row.attention || JSON.stringify(row) === JSON.stringify(previous));
      })) return;
    if (JSON.stringify(this.lastView.activities) === JSON.stringify(overview.activities)) return;
    this.show({ ...this.lastView, ...overview });
  }

  private updateLowAlert(low: boolean, input: MenubarBuildInput): void {
    const previous = this.wasLow;
    this.wasLow = low;
    if (!low) {
      if (this.lowNotification) dismissLocalDesktopNotification(this.lowNotification);
      return;
    }
    if (previous !== false || !this.overview.settings.lowAlert || !getDesktopNotificationsEnabled() || isLocalPrivacyScreenActive()) return;
    if (!Notification.isSupported()) return;
    const notification = new Notification({
      title: input.t('notify.lowTitle'),
      body: input.t('notify.lowBody'),
    });
    this.lowNotification = notification;
    const release = () => {
      if (this.lowNotification === notification) this.lowNotification = null;
    };
    notification.on('click', () => {
      if (this.started) this.presenter.open();
    });
    notification.on('failed', (_event, error) => {
      log.warn('quota low alert failed', { error: String(error) });
    });
    showLocalDesktopNotification(notification, release);
  }

  private async runDetailAction(sourceId: string): Promise<void> {
    const action = this.lastView?.details[sourceId]?.action;
    if (!action) return;
    switch (action.kind) {
      case 'new-task':
        await this.openTaskWith(action.providerId);
        return;
      case 'open-billing':
        openMainWindowBillingTopUp();
        return;
      case 'open-settings':
        openMainWindowVoiceSettings('providers');
        return;
      case 'open-app':
        showMainWindow();
        return;
      case 'none':
        return;
    }
  }

  private async openTaskWith(providerId: string): Promise<void> {
    try {
      if (pluginEngineKeyFromProviderId(providerId)) {
        const engine = listPluginEngineViews().find(
          (item) => item.providerId === providerId && !item.suspended && item.availability.state !== 'unavailable',
        );
        const model = engine
          ? engine.defaultModelAllowed !== false
            ? PLUGIN_ENGINE_DEFAULT_MODEL
            : engine.models[0]?.id ?? null
          : null;
        if (engine && model) {
          applyNewMakerDraftRoute({ harness: 'acp', providerId: engine.providerId, model, effort: '', fastMode: false });
        } else {
          log.info('no model available for plugin engine quota panel task', { providerId });
        }
        this.deps.openNewTask();
        return;
      }
      const { current, available } = await inspectAppDefaultModel();
      const route = current && current.harness !== 'acp' && !current.agentDeviceId && current.providerId === providerId
        ? current
        : available.find((option) => option.route.harness !== 'acp' && !option.route.agentDeviceId && option.route.providerId === providerId)?.route ?? null;
      if (route) applyNewMakerDraftRoute(route);
      else log.info('no model available for quota panel task', { providerId });
    } catch (error) {
      log.warn('quota panel could not preselect a model', { error: errorMessage(error) });
    }
    this.deps.openNewTask();
  }
}

function showMainWindow(): void {
  if (!focusMainWindow()) app.focus({ steal: true });
}

function sourceSettingErrorCode(error: unknown): string {
  return error instanceof OverrideSettingsError ? error.code : workdirDiagnosticErrorCode(error);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
